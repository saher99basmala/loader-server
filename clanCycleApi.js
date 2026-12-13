"use strict";

const express = require("express");
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");
const { XMLParser } = require("fast-xml-parser");

const router = express.Router();

const MAX_XML = Number(process.env.CLAN_CYCLE_MAX_XML || 50 * 1024 * 1024);
const TIMEOUT_MS = Number(process.env.CLAN_CYCLE_TIMEOUT_MS || 15000);
const PLAYRIX_BASE = process.env.PLAYRIX_BASE_URL || "https://township.playrix.com/api/1";
// Keep the same fallback as fetchCity.js for local/Render setups where
// neither environment variable has been configured yet.
const AES_KEY_TEXT = process.env.PLAYRIX_AES_KEY || process.env.FETCHCITY_AES_KEY || "Wucai6oj0sheiX3p";
const AES_KEY = Buffer.from(AES_KEY_TEXT, "utf8");

const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    parseTagValue: false,
    trimValues: false
});

const WORKERS_TEMPLATE_PATH = process.env.WORKERS_TEMPLATE_PATH ||
    path.join(__dirname, "workers-template.json");
fs.mkdirSync(path.dirname(WORKERS_TEMPLATE_PATH), { recursive: true });

function text(value) {
    if (value === undefined || value === null) return "";
    return String(value).trim();
}

function playrixBver(worker) {
    // APK TownshipLocalInfoReader reads Version.version and sends it raw.
    // In current saves this is commonly "40,1,0" (commas are intentional).
    const raw = text(worker && (worker.tsBver || worker.cityVersion || worker.buildVersion));
    return raw || "39.0.5";
}

function playrixFver(worker) {
    const raw = text(worker && (worker.tsFver || worker.buildVersion));
    return raw || "3900";
}

function clanIdMismatchError(leaderClanId, workerClanId) {
    const error = new Error(`leader clanId ${leaderClanId} does not match worker original clanId ${workerClanId}`);
    error.statusCode = 400;
    return error;
}

function asArray(value) {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
}

function firstAttr(node, names) {
    if (!node || typeof node !== "object") return "";
    for (const name of names) {
        const value = node[`@_${name}`] ?? node[name];
        if (text(value)) return text(value);
    }
    return "";
}

function findNodes(node, tag, out = []) {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
        for (const item of node) findNodes(item, tag, out);
        return out;
    }
    for (const [key, value] of Object.entries(node)) {
        const clean = key.includes(":") ? key.split(":").pop() : key;
        if (clean === tag) out.push(...asArray(value));
        if (value && typeof value === "object") findNodes(value, tag, out);
    }
    return out;
}

function firstNode(root, tag) {
    return findNodes(root, tag, [])[0] || null;
}

function findAttributeAnywhere(node, names) {
    if (!node || typeof node !== "object") return "";
    if (Array.isArray(node)) {
        for (const item of node) {
            const found = findAttributeAnywhere(item, names);
            if (found) return found;
        }
        return "";
    }
    for (const [key, value] of Object.entries(node)) {
        const clean = key.startsWith("@_") ? key.slice(2) : key;
        if (names.includes(clean) && text(value)) return text(value);
        if (value && typeof value === "object") {
            const found = findAttributeAnywhere(value, names);
            if (found) return found;
        }
    }
    return "";
}

function parseWorker(localInfoXml, gameInfoXml) {
    if (typeof localInfoXml !== "string" || !localInfoXml.trim()) {
        throw new Error("localInfoXml is required");
    }
    if (typeof gameInfoXml !== "string" || !gameInfoXml.trim()) {
        throw new Error("gameInfoXml is required");
    }
    if (Buffer.byteLength(localInfoXml, "utf8") > MAX_XML || Buffer.byteLength(gameInfoXml, "utf8") > MAX_XML) {
        throw new Error("XML exceeds configured size limit");
    }

    const local = parser.parse(localInfoXml);
    const game = parser.parse(gameInfoXml);
    const version = firstNode(local, "Version") || {};
    const aws = firstNode(local, "AWS") || {};
    const regataCenter = firstNode(game, "RegataCenter") || firstNode(local, "RegataCenter") || {};
    const regata = firstNode(game, "Regata") || firstNode(local, "Regata") || {};

    const cityId = firstAttr(aws, ["cityId", "city_id"]) || firstAttr(firstNode(local, "Var") || {}, ["cityId"]);
    const clanId = firstAttr(regataCenter, ["clanId", "clan_id"]) ||
        firstAttr(regata, ["clanId", "clan_id"]) ||
        firstAttr(firstNode(local, "Clan") || {}, ["clanId", "clan_id", "id"]) ||
        firstAttr(firstNode(game, "Clan") || {}, ["clanId", "clan_id", "id"]) ||
        findAttributeAnywhere(local, ["clanId", "clan_id"]) ||
        findAttributeAnywhere(game, ["clanId", "clan_id"]);
    const cityVersion = firstAttr(version, ["version", "ver"]);
    const buildVersion = firstAttr(version, ["FVer", "fver", "buildVersion"]) ||
        firstAttr(aws, ["FVer", "fver", "buildVersion"]);
    // APK TownshipLocalInfoReader supplies these as the protocol version
    // fields of WorkerItem, independently of the save's city Version text.
    const tsBver = cityVersion;
    const tsFver = buildVersion;
    const friend = firstNode(local, "friend") || {};
    const cityName = firstAttr(friend, ["city_name", "cityName", "name"]);
    const playerName = firstAttr(friend, ["playerName", "player_name", "name"]) || cityName;
    const playerPic = firstAttr(friend, ["playerPic", "player_pic", "pic", "picture", "avatar", "icon"]);
    const clanName = firstAttr(regataCenter, ["clanName", "clan_name", "name"]) ||
        firstAttr(firstNode(local, "Clan") || {}, ["clanName", "clan_name", "name"]) ||
        firstAttr(firstNode(game, "Clan") || {}, ["clanName", "clan_name", "name"]);
    const playerLevel = firstAttr(firstNode(local, "friend") || {}, ["level", "lvl"]);
    // The APK keeps the current token on the AWS node, but older save files
    // may place it under another auth/token node. Prefer AWS and only use a
    // narrow fallback for the same known token attribute names.
    const tsToken = firstAttr(aws, ["token", "tsToken", "ts-token"]) ||
        findAttributeAnywhere(local, ["tsToken", "ts-token", "ts_token"]);
    const regataId = firstAttr(regata, ["id", "regataId", "regata_id"]) ||
        firstAttr(regataCenter, ["id", "regataId", "regata_id"]) ||
        findAttributeAnywhere(game, ["regataId", "regata_id"]);

    if (!cityId) throw new Error("cityId was not found in LocalInfo.xml");
    if (!clanId) throw new Error("clanId was not found in RegataCenter/Regata");

    return {
        cityId,
        clanId,
        cityName,
        playerName,
        playerPic,
        clanName,
        playerLevel,
        cityVersion,
        buildVersion,
        tsBver,
        tsFver,
        tsToken,
        localInfoXml,
        gameInfoXml,
        regata: {
            id: regataId,
            clanId: firstAttr(regata, ["clanId", "clan_id"]),
            score: firstAttr(regata, ["score"])
        }
    };
}

function requireKey() {
    if (AES_KEY.length !== 16) {
        throw new Error("PLAYRIX_AES_KEY must be exactly 16 UTF-8 bytes");
    }
}

function encryptPayload(payload) {
    requireKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-128-gcm", AES_KEY, iv);
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
    const body = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { body, tsId: `002${iv.toString("hex")}${tag.toString("hex")}` };
}

function decryptPayload(body, tsId) {
    requireKey();
    if (!tsId || !String(tsId).startsWith("002")) return null;
    const hex = String(tsId).slice(3);
    if (hex.length < 56) return null;
    const iv = Buffer.from(hex.slice(0, 24), "hex");
    const tag = Buffer.from(hex.slice(24, 56), "hex");
    const decipher = crypto.createDecipheriv("aes-128-gcm", AES_KEY, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    const uncompressed = plain[0] === 0x1f && plain[1] === 0x8b ? zlib.gunzipSync(plain) : plain;
    return JSON.parse(uncompressed.toString("utf8"));
}

function decompressFetchCityResponse(decrypted) {
    const attempts = [
        () => zlib.gunzipSync(decrypted),
        () => zlib.inflateSync(decrypted),
        () => zlib.inflateRawSync(decrypted)
    ];
    for (const decode of attempts) {
        try { return decode(); } catch (_) { /* try the next supported format */ }
    }
    const trimmed = decrypted.toString("utf8").trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return decrypted;
    throw new Error("FetchCity response compression format is unsupported");
}

function upstreamError(status, body) {
    const error = new Error(`Playrix HTTP ${status}`);
    error.statusCode = status;
    error.body = body;
    return error;
}

function redactDiagnostic(value, depth = 0) {
    if (depth > 4) return "[truncated]";
    if (typeof value === "string") {
        return value
            .replace(/(ts[-_]?token|claim[-_]?token|authorization|cookie)\s*[:=]\s*["']?[^,\s"'}]+/gi, "$1=[redacted]")
            .slice(0, 4000);
    }
    if (Buffer.isBuffer(value)) return redactDiagnostic(value.toString("utf8"), depth + 1);
    if (Array.isArray(value)) return value.slice(0, 20).map(item => redactDiagnostic(item, depth + 1));
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, child] of Object.entries(value)) {
            if (/token|authorization|cookie|password|secret/i.test(key)) out[key] = "[redacted]";
            else out[key] = redactDiagnostic(child, depth + 1);
        }
        return out;
    }
    return value;
}

async function playrixRequest(operation, worker, payload, requestHeaders = {}) {
    const encrypted = encryptPayload(payload);
    const endpoint = `${PLAYRIX_BASE.replace(/\/$/, "")}/${operation}?cityId=${encodeURIComponent(worker.cityId)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const bver = playrixBver(worker);
    const fver = playrixFver(worker);
    const headers = {
        "Content-Type": "application/octet-stream",
        "Accept-Encoding": "gzip",
        "User-Agent": `Township/${bver} (Android 13)`,
        "ts-bver": bver,
        "x-version": bver,
        "ts-fver": fver,
        "ts-gpid": "new",
        "ts-token": requestHeaders["ts-token"] || requestHeaders["TS-TOKEN"] || worker.tsToken,
        "ts-id": encrypted.tsId,
        "ts-bp": operation === "SaveCity" ? "i" : "g",
        "isnewclanuienabled": "true",
        "IsNewClanUIEnabled": "true",
        "X-Request-ID": crypto.randomUUID()
    };
    for (const name of ["authorization", "cookie", "x-request-id", "ts-bp", "ts-token", "ts-bver", "ts-fver", "ts-gpid"]) {
        const supplied = requestHeaders[name] || requestHeaders[name.toLowerCase()] || requestHeaders[name.toUpperCase()];
        if (supplied) headers[name] = String(supplied);
    }

    try {
        const response = await fetch(endpoint, { method: "POST", headers, body: encrypted.body, signal: controller.signal });
        const responseBody = Buffer.from(await response.arrayBuffer());
        const responseTsId = response.headers.get("ts-id") || response.headers.get("TS-ID");
        const responseTsToken = response.headers.get("ts-token") || response.headers.get("TS-TOKEN") || "";
        if (responseTsToken) requestHeaders["ts-token"] = responseTsToken;
        let decoded = null;
        try { decoded = responseBody.length && responseTsId ? decryptPayload(responseBody, responseTsId) : null; } catch (_) { decoded = null; }
        if (!response.ok) {
            const error = upstreamError(response.status, decoded || responseBody.toString("utf8").slice(0, 1000));
            error.upstreamDetail = redactDiagnostic(decoded || responseBody.toString("utf8"));
            error.upstreamHeaders = {
                contentType: response.headers.get("content-type") || "",
                contentEncoding: response.headers.get("content-encoding") || "",
                requestId: response.headers.get("x-request-id") || "",
                hasTsId: Boolean(responseTsId),
                hasTsToken: Boolean(responseTsToken)
            };
            error.sentHeaders = {
                hasTsToken: Boolean(headers["ts-token"]),
                tsTokenLength: String(headers["ts-token"] || "").length,
                hasTsId: Boolean(headers["ts-id"]),
                hasTsBver: Boolean(headers["ts-bver"]),
                tsBver: String(headers["ts-bver"] || ""),
                hasTsFver: Boolean(headers["ts-fver"]),
                tsFver: String(headers["ts-fver"] || ""),
                tsBp: String(headers["ts-bp"] || ""),
                tsGpid: String(headers["ts-gpid"] || ""),
                userAgent: String(headers["User-Agent"] || ""),
                contentType: String(headers["Content-Type"] || "")
            };
            throw error;
        }
        return { status: response.status, decoded, tsToken: responseTsToken };
    } finally {
        clearTimeout(timer);
    }
}


// SaveCrypto 0x79 (inverse of fetchCity.js xorDecode79).
const SAVE79_TABLE_SIZE = 0x2D7;
const SAVE79_PROCESS_XOR = 0x396A8;
const SAVE79_TOTAL_XOR = 0xC5EED;
const SAVE79_TABLE_MULTIPLIER = 0x5BD1E995;
function save79Table(seed) {
    const table = Buffer.alloc(SAVE79_TABLE_SIZE);
    let state = seed >>> 0;
    for (let i = 0; i < table.length; i++) {
        state = Math.imul(state, SAVE79_TABLE_MULTIPLIER) >>> 0;
        table[i] = (state >>> 24) & 0xff;
    }
    return table;
}
function save79Encode(plain, seed = (crypto.randomBytes(4).readUInt32LE(0) >>> 0)) {
    if (!Buffer.isBuffer(plain)) plain = Buffer.from(plain);
    const rawSeed = (seed - 4) >>> 0;
    const table = save79Table(seed);
    const encoded = Buffer.alloc(plain.length);
    if (plain.length) {
        encoded[0] = (plain[0] ^ table[0]) & 0xff;
        for (let i = 1; i < plain.length; i++) {
            encoded[i] = (((plain[i] ^ table[i % table.length]) + plain[i - 1]) & 0xff);
        }
    }
    const total = (encoded.length + 8) >>> 0;
    const processLen = (encoded.length ^ SAVE79_PROCESS_XOR) >>> 0;
    const headerValue = (processLen + (SAVE79_TOTAL_XOR ^ total)) >>> 0;
    const out = Buffer.alloc(total);
    out[0] = 0x79;
    out.writeUInt32LE(headerValue, 1);
    out.writeUInt32LE(rawSeed, 4);
    encoded.copy(out, 8);
    return out;
}

// Apply the same save-side invariants used by the APK before SaveCity.
function patchWorkerRegataXml(xml, worker, task) {
    if (typeof xml !== "string" || !xml.trim()) throw new Error("worker mGameInfo XML is required for SaveCity");
    let out = xml;
    // These transient nodes are regenerated by the game/server and must not be copied.
    out = out.replace(/<PrevRegata\b[^>]*>[\s\S]*?<\/PrevRegata>/gi, "")
        .replace(/<Team\b[^>]*>[\s\S]*?<\/Team>/gi, "")
        .replace(/\s+(?:recalcScoreTime|recalcScoreLog)="[^"]*"/gi, "");
    const taskId = text(task.taskId) || "match3_remove_chips_yellow_green_1";
    const count = Math.max(1, Number(task.taskCount) || 100);
    // The APK stores the aggregate Regatta score in SaveCity: points per
    // task multiplied by the number of completed tasks. FinishRegataTask
    // still receives the per-task userScore separately.
    const score = Math.max(0, (Number(task.taskPoints) || 15000) * count);
    const now = Math.floor(Date.now() / 1000);
    function attr(tag, name, value) {
        const re = new RegExp(`(<${tag}\\b[^>]*\\s${name}=")[^"]*("[^>]*>)`, "i");
        if (re.test(out)) out = out.replace(re, `$1${String(value).replace(/"/g, "&quot;")}$2`);
        else out = out.replace(new RegExp(`(<${tag}\\b[^>]*)(>)`, "i"), `$1 ${name}="${String(value).replace(/"/g, "&quot;")}"$2`);
    }
    // Keep the active task visible and synchronize the score fields expected by Regata.
    attr("Regata", "score", score);
    attr("Regata", "scoreUpd", now);
    attr("Regata", "record", 0);
    attr("Regata", "pnum", 1);
    attr("Regata", "playersCountOnStart", 1);
    attr("RegataCenter", "score", score);
    attr("RegataCenter", "scoreUpd", now);
    attr("RegataCenter", "pnum", 1);
    attr("RegataCenter", "playersCountOnStart", 1);
    if (!new RegExp(`id=["']${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`, "i").test(out)) {
        const free = out.match(/<FreeTask\b[^>]*>/i);
        if (free) out = out.replace(free[0], `${free[0]} id="${taskId}"`);
    }
    return out;
}

async function fetchSaveCityTemplate(worker, headers) {
    // FetchCity uses a different request contract than normal API calls:
    // fetchCityId/cityVer/important, with ts-bp=i and the cityId query string.
    const encrypted = encryptPayload({
        cityId: "",
        cityVer: Number(String(worker.cityVersion || "").split(/[,.]/)[0]) || 0,
        fetchCityId: worker.cityId,
        important: true
    });
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const response = await fetch(`${PLAYRIX_BASE.replace(/\/$/, "")}/FetchCity?cityId=${encodeURIComponent(worker.cityId)}`, {
            method: "POST",
            headers: {
                "Content-Type": "application/octet-stream",
                "Accept-Encoding": "identity",
                "User-Agent": "okhttp/4.9.0",
                "ts-bp": "i",
                "ts-bver": playrixBver(worker),
                "ts-fver": playrixFver(worker),
                "ts-gpid": "new",
                "ts-id": encrypted.tsId
            },
            body: encrypted.body,
            signal: controller.signal
        });
        const body = Buffer.from(await response.arrayBuffer());
        const responseTsId = response.headers.get("ts-id") || response.headers.get("TS-ID");
        const responseTsToken = response.headers.get("ts-token") || response.headers.get("TS-TOKEN") || "";
        if (responseTsToken) headers["ts-token"] = responseTsToken;
        if (!response.ok) throw upstreamError(response.status, body.toString("utf8").slice(0, 1000));
        if (!responseTsId) throw new Error("FetchCity response missing ts-id");
        const decrypted = (() => {
            requireKey();
            const hex = String(responseTsId).slice(3);
            if (hex.length < 56) throw new Error("FetchCity response ts-id is invalid");
            const iv = Buffer.from(hex.slice(0, 24), "hex");
            const tag = Buffer.from(hex.slice(24, 56), "hex");
            const decipher = crypto.createDecipheriv("aes-128-gcm", AES_KEY, iv);
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(body), decipher.final()]);
        })();
        const decoded = JSON.parse(decompressFetchCityResponse(decrypted).toString("utf8"));
        const candidate = decoded && decoded.result && typeof decoded.result === "object"
            ? decoded.result
            : decoded;
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
            throw new Error("FetchCity returned no SaveCity template");
        }
        return candidate;
      } catch (error) {
        lastError = error;
        if (error.statusCode !== 403 || attempt === 3) throw error;
        await wait(700 * attempt);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error("FetchCity failed");
}

async function saveCityPayload(worker, headers, task, log) {
    const patched = patchWorkerRegataXml(worker.gameInfoXml, worker, task);
    const compressed = zlib.gzipSync(Buffer.from(patched, "utf8"));
    const encoded = save79Encode(compressed);
    log.push({ stage: "savecity_template_request", ok: false });
    const template = await fetchSaveCityTemplate(worker, headers);
    log[log.length - 1].ok = true;
    const current = Number(String(worker.cityVersion || "").split(/[,.]/)[0]) || 0;
    const templateVer = Number(template.ver) || current;
    const prev = Number(template.prev) || 0;
    const ver = Math.max(templateVer + 1, current + 1, Math.floor(Date.now() / 1000));
    // APK behavior: clone the complete FetchCity JSON object, then overwrite these fields.
    return Object.assign({}, template, {
        cityId: worker.cityId,
        data: encoded.toString("base64"),
        prev,
        ver
    });
}

async function saveCity(worker, headers, payload) {
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            return updateSessionToken(headers, await playrixRequest("SaveCity", worker, payload, headers));
        } catch (error) {
            lastError = error;
            if (error.statusCode !== 403 || attempt === 2) throw error;
            // Retry the same versioned SaveCity payload once. No clan or task
            // mutation is repeated, and the payload remains idempotent.
            await wait(900);
        }
    }
    throw lastError || new Error("SaveCity failed");
}

async function saveCityBeforeFinish(worker, headers, task, log) {
    log.push({ stage: "savecity_prepare", ok: false });
    const payload = await saveCityPayload(worker, headers, task, log);
    log[log.length - 1].ok = true;
    log.push({ stage: "savecity_request", ok: false, cityId: worker.cityId, ver: payload.ver });
    const response = await saveCity(worker, headers, payload);
    log[log.length - 1].ok = true;
    if (!response || response.status < 200 || response.status >= 300) throw new Error("SaveCity did not return success");
    if (response.decoded && response.decoded.error) throw new Error("SaveCity returned an error");
    worker.cityVersion = String(payload.ver);
    log.push({ stage: "savecity_verified", ok: true, ver: payload.ver });
    return response;
}

function memberClanId(response) {
    const result = response && response.result ? response.result : response;
    const member = result && (result.clanMember || result.member);
    const direct = text(member && (member.clanId || member.clan_id)) || text(result && (result.clanId || result.clan_id));
    if (direct) return direct;

    // Some responses wrap the member object under a versioned/nested field.
    // Search only for clanId/clan_id keys, without logging the response body.
    function findClanId(value) {
        if (!value || typeof value !== "object") return "";
        if (Array.isArray(value)) {
            for (const item of value) {
                const found = findClanId(item);
                if (found) return found;
            }
            return "";
        }
        for (const [key, child] of Object.entries(value)) {
            if ((key === "clanId" || key === "clan_id") && text(child)) return text(child);
            const found = findClanId(child);
            if (found) return found;
        }
        return "";
    }
    return findClanId(response);
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function updateSessionToken(requestHeaders, response) {
    if (response && response.tsToken) {
        requestHeaders["ts-token"] = response.tsToken;
    }
    return response;
}

async function verifyMemberClan(worker, requestHeaders, attempts = 5) {
    let lastClanId = "";
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const response = updateSessionToken(requestHeaders, await playrixRequest("GetClanMemberData", worker, {
                cityId: worker.cityId, userId: worker.cityId, consistentRead: false, more: true
            }, requestHeaders));
            lastClanId = memberClanId(response.decoded);
            if (lastClanId) return lastClanId;
        } catch (error) {
            if (error.statusCode !== 403) throw error;
            // Retry the verification only; do not repeat AddClanMember.
        }
        if (attempt < attempts) await wait(1000);
    }
    return lastClanId;
}

async function verifyMemberLeft(worker, requestHeaders, attempts = 5) {
    let lastClanId = "";
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const response = updateSessionToken(requestHeaders, await playrixRequest("GetClanMemberData", worker, {
                cityId: worker.cityId, userId: worker.cityId, consistentRead: false, more: true
            }, requestHeaders));
            lastClanId = memberClanId(response.decoded);
            if (!lastClanId) return true;
        } catch (error) {
            if (error.statusCode !== 403) throw error;
            // A rotated/short-lived session token can briefly produce 403.
            // Retry verification only; never repeat RemoveClanMember here.
        }
        if (attempt < attempts) await wait(1000);
    }
    return false;
}

async function executeCycle(worker, requestHeaders, log) {
    const originalClanId = worker.clanId;
    log.push({ stage: "parsed", ok: true, cityId: worker.cityId, clanId: originalClanId });

    updateSessionToken(requestHeaders, await playrixRequest("RemoveClanMember", worker, {
        cityId: worker.cityId, clanId: originalClanId, userId: worker.cityId,
        force: true, maxType: 4, newResultFormat: 1,
        searchClanHashV2: "489_1_1_101_0", searchClanRange: 0
    }, requestHeaders));
    log.push({ stage: "leave_request", ok: true });

    const leftVerified = await verifyMemberLeft(worker, requestHeaders, 5);
    if (!leftVerified) {
        const check = await playrixRequest("GetClanMemberData", worker, {
            cityId: worker.cityId, userId: worker.cityId, consistentRead: true, more: true
        }, requestHeaders);
        const clanAfterLeave = memberClanId(check.decoded);
        throw new Error(`leave verification failed: member still belongs to ${clanAfterLeave || "an unknown clan"}`);
    }
    log.push({ stage: "leave_verified", ok: true });

    updateSessionToken(requestHeaders, await playrixRequest("AddClanMember", worker, {
        cityId: worker.cityId, userId: worker.cityId, clanId: originalClanId,
        donateVersion: 537, from: "free", level: Number(worker.playerLevel) || 20,
        name: worker.playerName || worker.cityName || "Township", opt: 0, pic: worker.playerPic || "", rMul: "", resultVersion: 2,
        rp: true, searchClanHashV2: "489_1_1_101_0", searchClanRange: 0,
        sp: "", type: 1
    }, requestHeaders));
    log.push({ stage: "join_request", ok: true });

    const clanAfterJoin = await verifyMemberClan(worker, requestHeaders, 5);
    if (clanAfterJoin !== originalClanId) {
        throw new Error(`join verification failed: expected ${originalClanId}, got ${clanAfterJoin || "empty"}`);
    }
    log.push({ stage: "join_verified", ok: true, clanId: clanAfterJoin });
    return { ok: true, originalClanId, finalClanId: clanAfterJoin, log };
}

function parseLocalTask(body, worker) {
    const input = body && body.task && typeof body.task === "object" ? body.task : {};
    const taskId = text(input.taskId || input.id);

    const regataId = Number(input.regataId || worker.regata.id || 0);
    if (!Number.isFinite(regataId) || regataId < 0) throw new Error("task.regataId is invalid");

    return {
        taskId,
        regataId,
        taskCount: Math.max(0, Number(input.taskCount || 0)),
        taskPoints: Math.max(0, Number(input.taskPoints || input.score || 0)),
        league: Math.max(0, Number(input.league || 0)),
        regataMode: Math.max(1, Number(input.regataMode || 5)),
        options: text(input.options),
        completed: Math.max(1, Number(input.completed || 1)),
        refused: Number(input.refused || 0) ? 1 : 0,
        retry: input.retry === undefined ? true : Boolean(input.retry),
        rp: input.rp === undefined ? true : Boolean(input.rp)
    };
}

function firstTaskIdForRegata(decoded, regataId) {
    const root = decoded && decoded.result ? decoded.result : decoded;
    const list = root && Array.isArray(root.regataList) ? root.regataList : [];
    const current = list.find(item => Number(item && item.regataId) === Number(regataId)) || list[0];
    if (!current || typeof current !== "object") return "";
    for (const [key, value] of Object.entries(current)) {
        if (!/^t\d+$/i.test(key)) continue;
        if (value && typeof value === "object" && text(value.id)) return text(value.id);
        if (typeof value === "string" && value.trim().startsWith("{")) {
            try {
                const parsed = JSON.parse(value);
                if (parsed && text(parsed.id)) return text(parsed.id);
            } catch (_) {
                // Ignore malformed historical task entries and inspect the next task.
            }
        }
    }
    return "";
}

function firstRegataId(decoded) {
    const root = decoded && decoded.result ? decoded.result : decoded;
    const list = root && Array.isArray(root.regataList) ? root.regataList : [];
    for (const item of list) {
        const id = Number(item && (item.regataId || item.regata_id || item.id));
        if (Number.isFinite(id) && id > 0) return id;
    }
    return 0;
}

async function getRegataResult(worker, requestHeaders) {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            return updateSessionToken(requestHeaders, await playrixRequest("GetRegataResult", worker, {
                cityId: worker.cityId,
                clanId: worker.clanId
            }, requestHeaders));
        } catch (error) {
            lastError = error;
            if (error.statusCode !== 403 || attempt === 3) throw error;
            // Playrix may briefly reject a request while rotating the session token.
            // Retry only the read; never repeat a mutating operation here.
            await wait(700 * attempt);
        }
    }
    throw lastError || new Error("GetRegataResult failed");
}

async function finishRegataTask(worker, requestHeaders, task) {
    const shortMemberId = worker.cityId.length >= 3 ? worker.cityId.slice(0, 3) : worker.cityId;
    const completed = Math.max(1, task.completed || task.taskCount + 1);
    const takenData = {
        c: task.taskCount + 1,
        id: task.taskId
    };
    return updateSessionToken(requestHeaders, await playrixRequest("FinishRegataTask", worker, {
        action: "sync",
        cityId: worker.cityId,
        clanId: worker.clanId,
        completed,
        league: task.league,
        options: task.options,
        refused: task.refused,
        regataId: task.regataId,
        regataMode: task.regataMode,
        retry: task.retry,
        rp: task.rp,
        score: -1,
        shortMemberId,
        takenData,
        userScore: task.taskPoints || 15000
    }, requestHeaders));
}

async function sendLeaderInvite(leader, worker, leaderHeaders) {
    const payload = {
        cityId: leader.cityId,
        clanId: leader.clanId,
        clanName: leader.clanName || "Township",
        flagData: "12,16,0,16,0,1",
        fromId: leader.cityId,
        fromLevel: Math.max(20, Number(leader.playerLevel) || 20),
        fromName: leader.playerName || leader.cityName || "Township",
        fromType: 3,
        league: 0,
        text: "",
        userId: worker.cityId
    };
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            return updateSessionToken(leaderHeaders, await playrixRequest("SendClanInvite", leader, payload, leaderHeaders));
        } catch (error) {
            lastError = error;
            if (error.statusCode !== 403 || attempt === 2) throw error;
            // A 403 can accompany a rotated ts-token. playrixRequest already
            // copies a response token into leaderHeaders before throwing.
            await wait(500);
        }
    }
    throw lastError || new Error("SendClanInvite failed");
}

async function acceptLeaderInvite(worker, requestHeaders, originalClanId, from = "invite", searchClanHashV2 = "489_1_1_101_0") {
    return updateSessionToken(requestHeaders, await playrixRequest("AddClanMember", worker, {
        cityId: worker.cityId,
        userId: worker.cityId,
        clanId: originalClanId,
        donateVersion: 537,
        from,
        level: Math.max(20, Number(worker.playerLevel) || 20),
        name: worker.playerName || worker.cityName || "Township",
        opt: 0,
        pic: worker.playerPic || "",
        rMul: "",
        resultVersion: 2,
        rp: true,
        searchClanHashV2: searchClanHashV2 || "",
        searchClanRange: 0,
        sp: "",
        type: 1
    }, requestHeaders));
}

async function acceptInviteLikeApk(worker, requestHeaders, expectedClanId) {
    try {
        return { response: await acceptLeaderInvite(worker, requestHeaders, expectedClanId), alreadyMember: false };
    } catch (error) {
        if (error.statusCode !== 403) throw error;
        const actualClanId = await verifyMemberClan(worker, requestHeaders, 3);
        if (actualClanId !== expectedClanId) throw error;
        return { response: null, alreadyMember: true };
    }
}

async function acceptClanLikeApk(worker, workerHeaders, leader, leaderHeaders, expectedClanId, log) {
    try {
        const free = await acceptLeaderInvite(worker, workerHeaders, expectedClanId, "free", "489_1_1_101_0");
        // A 2xx response can mean that the request was accepted for
        // processing, not that the membership projection is already updated.
        // Verify it before skipping the APK invite fallback.
        const freeClanId = await verifyMemberClan(worker, workerHeaders, 3);
        log.push({
            stage: "worker_free_membership_check",
            ok: freeClanId === expectedClanId,
            clanId: freeClanId || ""
        });
        if (freeClanId === expectedClanId) {
            return { response: free, alreadyMember: true, inviteSent: false };
        }
    } catch (freeError) {
        // The APK proceeds to the invitation path when free join is rejected;
        // an accepted-but-not-yet-visible free join follows the same path.
        if (freeError.statusCode && freeError.statusCode !== 403) throw freeError;
    }
    {
        try {
            await sendLeaderInvite(leader, worker, leaderHeaders);
        } catch (inviteSendError) {
            log.push({
                stage: "leader_session_check",
                implementation: "apk-parity-raw-bver-20261213",
                ok: Boolean(text(leaderHeaders["ts-token"] || leaderHeaders["TS-TOKEN"] || leader.tsToken)),
                protocolBver: playrixBver(leader),
                protocolFver: playrixFver(leader),
                clanNamePresent: Boolean(text(leader.clanName)),
                playerLevel: Number(leader.playerLevel) || 0
            });
            log.push({
                stage: "leader_invite_request",
                ok: false,
                leaderCityId: leader.cityId,
                workerCityId: worker.cityId,
                upstreamStatus: inviteSendError.statusCode || null
            });
            throw inviteSendError;
        }
        log.push({ stage: "leader_invite_request", ok: true, leaderCityId: leader.cityId, workerCityId: worker.cityId });
        await wait(30);
        try {
            const joined = await acceptLeaderInvite(worker, workerHeaders, expectedClanId, "invite", "");
            return { response: joined, alreadyMember: false, inviteSent: true };
        } catch (inviteError) {
            log.push({ stage: "worker_accept_invite_attempt", ok: false, from: "invite", attempt: 1, upstreamStatus: inviteError.statusCode || null });
            // APK retries the invite-form AddClanMember once before falling
            // back to a member check.
            try {
                const joinedRetry = await acceptLeaderInvite(worker, workerHeaders, expectedClanId, "invite", "");
                return { response: joinedRetry, alreadyMember: false, inviteSent: true };
            } catch (retryError) {
                log.push({ stage: "worker_accept_invite_attempt", ok: false, from: "invite", attempt: 2, upstreamStatus: retryError.statusCode || null });
                if (retryError.statusCode !== 403) throw retryError;
                const actualClanId = await verifyMemberClan(worker, workerHeaders, 3);
                if (actualClanId !== expectedClanId) throw retryError;
                return { response: null, alreadyMember: true, inviteSent: true };
            }
        }
    }
}

async function executeLeaderWorkerFlow(worker, leader, workerHeaders, leaderHeaders, task, log) {
    const targetClanId = leader.clanId;
    log.push({ stage: "clan_id_target", ok: true, source: "leader_file", workerPreviousClanId: worker.clanId, targetClanId });

    log.push({ stage: "task_read_regata_request", ok: false, cityId: worker.cityId });
    const before = await getRegataResult(worker, workerHeaders);
    log[log.length - 1].ok = true;
    if (task.regataId <= 0) task.regataId = firstRegataId(before.decoded);
    if (task.regataId <= 0) throw new Error("regataId was not found in GetRegataResult");
    if (!task.taskId) task.taskId = firstTaskIdForRegata(before.decoded, task.regataId);
    if (!task.taskId) throw new Error(`no active task was found in GetRegataResult for regataId ${task.regataId}; no clan change was performed`);
    if (!regataContainsTask(before.decoded, task.taskId)) throw new Error(`taskId ${task.taskId} was not found in current Regatta; no clan change was performed`);
    log.push({ stage: "leader_worker_validated", ok: true, workerCityId: worker.cityId, leaderCityId: leader.cityId, clanId: worker.clanId, taskId: task.taskId });

    updateSessionToken(workerHeaders, await playrixRequest("RemoveClanMember", worker, {
        cityId: worker.cityId, clanId: worker.clanId, userId: worker.cityId,
        force: true, maxType: 4, newResultFormat: 1,
        searchClanHashV2: "489_1_1_101_0", searchClanRange: 0
    }, workerHeaders));
    log.push({ stage: "worker_leave_request", ok: true });
    if (!await verifyMemberLeft(worker, workerHeaders, 5)) throw new Error("worker leave verification failed");
    log.push({ stage: "worker_leave_verified", ok: true });

    let accepted;
    try {
        accepted = await acceptClanLikeApk(worker, workerHeaders, leader, leaderHeaders, targetClanId, log);
    } catch (error) {
        log.push({ stage: "worker_accept_invite", ok: false, upstreamStatus: error.statusCode || null });
        throw error;
    }
    log.push({ stage: "worker_accept_invite", ok: true, alreadyMember: accepted.alreadyMember });
    // A 2xx AddClanMember response only means that the request was accepted.
    // The APK can return before the membership projection is readable, so the
    // server must verify the worker's actual membership before reporting 200.
    log.push({ stage: "leader_join_membership_check", ok: false });
    const joinedClanId = await verifyMemberClan(worker, workerHeaders, 8);
    if (joinedClanId !== targetClanId) {
        const error = new Error(`leader invite join verification failed: expected ${targetClanId}, got ${joinedClanId || "empty"}`);
        error.statusCode = joinedClanId ? 502 : 403;
        throw error;
    }
    log[log.length - 1].ok = true;
    log.push({ stage: "leader_join_verified", ok: true, clanId: joinedClanId, verification: "get_clan_member_data" });
    worker.clanId = targetClanId;

    log.push({ stage: "finish_regata_task_request", ok: false, taskId: task.taskId, regataId: task.regataId, taskPoints: task.taskPoints });
    await saveCityBeforeFinish(worker, workerHeaders, task, log);
    const finished = await finishRegataTask(worker, workerHeaders, task);
    log[log.length - 1].ok = true;
    log.push({ stage: "finish_regata_task", ok: true, decoded: finished.decoded || null });

    let after = null;
    let afterVerification = "verified";
    try {
        after = await getRegataResult(worker, workerHeaders);
        log.push({ stage: "regata_result_after", ok: true, resultAvailable: Boolean(after.decoded) });
    } catch (error) {
        if (error.statusCode !== 403) throw error;
        afterVerification = "pending_403";
        log.push({ stage: "regata_result_after", ok: false, verification: "pending", warning: "final GetRegataResult returned HTTP 403" });
    }
    return { task, before: before.decoded || null, after: after && after.decoded ? after.decoded : null, afterVerification };
}

async function executeTaskOnly(worker, headers, task, log) {
    log.push({ stage: "task_read_regata_request", ok: false, cityId: worker.cityId });
    const before = await getRegataResult(worker, headers);
    log[log.length - 1].ok = true;
    if (task.regataId <= 0) task.regataId = firstRegataId(before.decoded);
    if (task.regataId <= 0) throw new Error("regataId was not found in GetRegataResult");
    if (!task.taskId) task.taskId = firstTaskIdForRegata(before.decoded, task.regataId);
    if (!task.taskId || !regataContainsTask(before.decoded, task.taskId)) throw new Error(`taskId ${task.taskId || ""} was not found in current Regatta`);
    log.push({ stage: "finish_regata_task_request", ok: false, taskId: task.taskId, regataId: task.regataId, taskPoints: task.taskPoints });
    await saveCityBeforeFinish(worker, headers, task, log);
    const finished = await finishRegataTask(worker, headers, task);
    log[log.length - 1].ok = true;
    log.push({ stage: "finish_regata_task", ok: true, taskId: task.taskId, decoded: finished.decoded || null });
    return { task, before: before.decoded || null, after: null, afterVerification: "not_requested" };
}

async function leaveOnly(worker, headers, log, clanIdOverride = "") {
    // APK callDirectLeaveClan receives the current master/leader clan id.
    // Prefer the dynamically parsed leader value when the leader file is
    // supplied; fall back to the worker save for the standalone path.
    const originalClanId = text(clanIdOverride) || worker.clanId;
    const leaveLogIndex = log.length;
    log.push({ stage: "worker_leave_request", ok: false, clanId: originalClanId, source: text(clanIdOverride) ? "leader_file" : "worker_file" });
    log.push({
        stage: "worker_session_check",
        ok: Boolean(text(headers["ts-token"] || headers["TS-TOKEN"] || worker.tsToken)),
        cityVersion: worker.cityVersion || "",
        buildVersion: worker.buildVersion || "",
        protocolBver: playrixBver(worker),
        protocolFver: playrixFver(worker)
    });
    const payload = {
        cityId: worker.cityId, clanId: originalClanId, userId: worker.cityId,
        force: true, maxType: 4, newResultFormat: 1,
        searchClanHashV2: "489_1_1_101_0", searchClanRange: 0
    };
    let leaveResponse = null;
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            leaveResponse = updateSessionToken(headers, await playrixRequest("RemoveClanMember", worker, payload, headers));
            break;
        } catch (error) {
            lastError = error;
            log.push({ stage: "worker_leave_attempt", ok: false, attempt, upstreamStatus: error.statusCode || null });
            if (error.statusCode !== 403 || attempt === 2) throw error;
            await wait(500);
        }
    }
    if (!leaveResponse && lastError) throw lastError;
    log[leaveLogIndex].ok = true;
    if (!await verifyMemberLeft(worker, headers, 5)) throw new Error("worker leave verification failed");
    log.push({ stage: "worker_leave_verified", ok: true });
    return { originalClanId, finalClanId: "" };
}

async function rejoinOnly(worker, leader, workerHeaders, leaderHeaders, log) {
    const targetClanId = leader.clanId;
    log.push({ stage: "clan_id_target", ok: true, source: "leader_file", workerPreviousClanId: worker.clanId, targetClanId });
    let accepted;
    try {
        accepted = await acceptClanLikeApk(worker, workerHeaders, leader, leaderHeaders, targetClanId, log);
    } catch (error) {
        log.push({ stage: "worker_accept_invite", ok: false, upstreamStatus: error.statusCode || null });
        throw error;
    }
    log.push({ stage: "worker_accept_invite", ok: true, alreadyMember: accepted.alreadyMember });
    log.push({ stage: "leader_join_membership_check", ok: false });
    const finalClanId = await verifyMemberClan(worker, workerHeaders, 8);
    if (finalClanId !== targetClanId) {
        const error = new Error(`leader invite join verification failed: expected ${targetClanId}, got ${finalClanId || "empty"}`);
        error.statusCode = finalClanId ? 502 : 403;
        throw error;
    }
    log[log.length - 1].ok = true;
    log.push({ stage: "leader_join_verified", ok: true, clanId: finalClanId, verification: "get_clan_member_data" });
    return { originalClanId: worker.clanId, finalClanId };
}

function regataContainsTask(value, taskId) {
    if (typeof value === "string" && value.trim().startsWith("{")) {
        try { return regataContainsTask(JSON.parse(value), taskId); } catch (_) { return false; }
    }
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some(item => regataContainsTask(item, taskId));
    for (const [key, child] of Object.entries(value)) {
        if ((key === "id" || /^t\d+$/i.test(key)) && text(child) === taskId) return true;
        if (regataContainsTask(child, taskId)) return true;
    }
    return false;
}

async function executeLocalWorker(worker, requestHeaders, task, log) {
    const before = await getRegataResult(worker, requestHeaders);
    if (task.regataId <= 0) task.regataId = firstRegataId(before.decoded);
    if (task.regataId <= 0) throw new Error("regataId was not found in GetRegataResult");
    if (!task.taskId) task.taskId = firstTaskIdForRegata(before.decoded, task.regataId);
    if (!task.taskId) throw new Error(`no active task was found in GetRegataResult for regataId ${task.regataId}; no clan change was performed`);
    log.push({ stage: "local_worker_validated", ok: true, taskId: task.taskId, regataId: task.regataId, taskSource: "request_or_current_regata" });
    if (!before.decoded || !regataContainsTask(before.decoded, task.taskId)) {
        throw new Error(`taskId ${task.taskId} was not found in GetRegataResult for regataId ${task.regataId}; no clan change was performed`);
    }
    log.push({ stage: "regata_result_before", ok: true, taskIdVerified: true });

    const cycle = await executeCycle(worker, requestHeaders, log);

    await saveCityBeforeFinish(worker, requestHeaders, task, log);
    const finished = await finishRegataTask(worker, requestHeaders, task);
    log.push({ stage: "finish_regata_task", ok: true, decoded: finished.decoded || null });

    let after = null;
    let afterVerification = "verified";
    try {
        after = await getRegataResult(worker, requestHeaders);
        log.push({ stage: "regata_result_after", ok: true, taskId: task.taskId, resultAvailable: Boolean(after.decoded) });
    } catch (error) {
        if (error.statusCode !== 403) throw error;
        afterVerification = "pending_403";
        log.push({
            stage: "regata_result_after",
            ok: false,
            verification: "pending",
            warning: "FinishRegataTask succeeded, but the final GetRegataResult request returned HTTP 403"
        });
    }

    return {
        cycle,
        task,
        regataBefore: before.decoded || null,
        regataAfter: after && after.decoded ? after.decoded : null,
        afterVerification
    };
}

router.get("/health", (_req, res) => res.json({ ok: true, service: "single-worker-clan-cycle" }));

router.post("/workers-template/upload", express.raw({ type: "*/*", limit: "50mb" }), (req, res) => {
    try {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "object" ? JSON.stringify(req.body) : String(req.body || ""), "utf8");
        const template = JSON.parse(raw.toString("utf8"));
        if (!template || typeof template !== "object" || !template.leader || !Array.isArray(template.workers)) {
            return res.status(400).json({ ok: false, error: "workers.json template must contain leader and workers" });
        }
        fs.writeFileSync(WORKERS_TEMPLATE_PATH, JSON.stringify(template, null, 2), "utf8");
        return res.json({ ok: true, operation: "workers_template_upload", size: raw.length, workerCount: template.workers.length });
    } catch (_) {
        return res.status(400).json({ ok: false, error: "invalid workers.json template" });
    }
});

function sendWorkersTemplate(_req, res) {
    if (!fs.existsSync(WORKERS_TEMPLATE_PATH)) {
        return res.status(404).json({ ok: false, error: "workers.json template has not been uploaded" });
    }
    res.type("application/json");
    return res.send(fs.readFileSync(WORKERS_TEMPLATE_PATH, "utf8"));
}

router.get("/workers-template", sendWorkersTemplate);
router.post("/workers-template", sendWorkersTemplate);

function workerFromJsonRecord(record, fallbackClanId, fallbackClanName) {
    if (!record || typeof record !== "object") throw new Error("workers.json account record is required");
    const worker = {
        cityId: text(record.city_id),
        clanId: text(fallbackClanId),
        clanName: text(fallbackClanName),
        playerName: text(record.player_name),
        playerPic: text(record.player_pic),
        playerLevel: text(record.player_level),
        cityVersion: text(record.city_ver),
        tsBver: text(record.ts_bver),
        tsFver: text(record.ts_fver),
        tsToken: text(record.ts_token),
        gameInfoXml: "",
        localInfoXml: "",
        regata: { id: "", clanId: text(fallbackClanId), score: "" }
    };
    if (!worker.cityId) throw new Error("workers.json account city_id is required");
    if (!worker.tsToken) throw new Error("workers.json account ts_token is required");
    return worker;
}

router.post("/workers/execute", async (req, res) => {
    const startedAt = Date.now();
    const log = [];
    try {
        const body = req.body || {};
        const template = body.workers ? body : (body.template || {});
        const workerRecord = Array.isArray(template.workers) ? template.workers[0] : null;
        const leaderRecord = template.leader;
        const targetClanId = text(template.master_clan_id || template.clan_id || template.leader_clan_id);
        const targetClanName = text(template.master_clan_name || template.clan_name || template.leader_clan_name);
        const worker = workerFromJsonRecord(workerRecord, text(template.clan_id), text(template.clan_name));
        const leader = workerFromJsonRecord(leaderRecord, targetClanId, targetClanName);
        const workerHeaders = { "ts-token": worker.tsToken };
        const leaderHeaders = { "ts-token": leader.tsToken };
        const action = text(body.action || "leave_rejoin").toLowerCase();
        if (action !== "leave_rejoin") throw new Error("workers execution supports action=leave_rejoin only");
        const left = await leaveOnly(worker, workerHeaders, log, worker.clanId);
        const joined = await rejoinOnly(worker, leader, workerHeaders, leaderHeaders, log);
        return res.json({ ok: true, operation: "workers_json_leave_rejoin", worker: { cityId: worker.cityId, originalClanId: left.originalClanId, finalClanId: joined.finalClanId }, log, durationMs: Date.now() - startedAt });
    } catch (error) {
        return res.status(error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502).json({
            ok: false,
            operation: "workers_json_leave_rejoin",
            error: error.message || "workers execution failed",
            upstreamStatus: error.statusCode || null,
            upstreamDetail: error.upstreamDetail || null,
            upstreamHeaders: error.upstreamHeaders || null,
            sentHeaders: error.sentHeaders || null,
            log,
            durationMs: Date.now() - startedAt
        });
    }
});

// Clan Master: parse the locally supplied leader/worker saves and return only
// the non-secret metadata needed by the Lua menu. No file is read from disk.
router.post("/leader-worker/inspect", (req, res) => {
    try {
        const body = req.body || {};
        const workerBody = body.worker || {};
        const leaderBody = body.leader || {};
        const worker = parseWorker(
            workerBody.localInfoXml || workerBody.LocalInfoXml,
            workerBody.mGameInfoXml || workerBody.MGameInfoXml
        );
        const leader = parseWorker(
            leaderBody.localInfoXml || leaderBody.LocalInfoXml,
            leaderBody.mGameInfoXml || leaderBody.MGameInfoXml
        );
        return res.json({
            ok: true,
            operation: "clan_master_inspect",
            worker: {
                cityId: worker.cityId,
                cityName: worker.cityName,
                playerName: worker.playerName,
                playerLevel: worker.playerLevel,
                clanId: worker.clanId,
                clanName: worker.clanName,
                cityVersion: worker.cityVersion,
                buildVersion: worker.buildVersion,
                regata: worker.regata
            },
            leader: {
                cityId: leader.cityId,
                cityName: leader.cityName,
                playerName: leader.playerName,
                playerLevel: leader.playerLevel,
                clanId: leader.clanId,
                clanName: leader.clanName,
                cityVersion: leader.cityVersion,
                buildVersion: leader.buildVersion,
                regata: leader.regata
            }
        });
    } catch (error) {
        return res.status(400).json({ ok: false, operation: "clan_master_inspect", error: error.message || "inspect failed" });
    }
});

// Local worker flow: validate task -> read Regatta -> leave/rejoin -> finish task -> verify result.
router.post("/local-worker/execute", async (req, res) => {
    const startedAt = Date.now();
    const log = [];
    try {
        const body = req.body || {};
        const worker = parseWorker(body.localInfoXml || body.LocalInfoXml, body.mGameInfoXml || body.MGameInfoXml);
        const task = parseLocalTask(body, worker);
        const result = await executeLocalWorker(worker, body.playrixHeaders || {}, task, log);
        return res.json({
            ok: true,
            operation: "local_worker_regata_leave_rejoin",
            worker: {
                cityId: worker.cityId,
                cityName: worker.cityName,
                playerLevel: worker.playerLevel,
                cityVersion: worker.cityVersion,
                originalClanId: result.cycle.originalClanId,
                finalClanId: result.cycle.finalClanId,
                regata: worker.regata
            },
            task: result.task,
            regataBefore: result.regataBefore,
            regataAfter: result.regataAfter,
            afterVerification: result.afterVerification,
            log,
            durationMs: Date.now() - startedAt
        });
    } catch (error) {
        console.error("[LocalWorker]", error.statusCode || "ERROR", error.message || error);
        return res.status(error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502).json({
            ok: false,
            operation: "local_worker_regata_leave_rejoin",
            error: error.message || "local worker flow failed",
            upstreamStatus: error.statusCode || null,
            log,
            durationMs: Date.now() - startedAt
        });
    }
});

router.post("/execute", async (req, res) => {
    const startedAt = Date.now();
    const log = [];
    try {
        const body = req.body || {};
        const worker = parseWorker(body.localInfoXml || body.LocalInfoXml, body.mGameInfoXml || body.MGameInfoXml);
        const result = await executeCycle(worker, body.playrixHeaders || {}, log);
        return res.json({ ok: true, operation: "single_worker_leave_rejoin", worker: {
            cityId: worker.cityId, cityName: worker.cityName, playerLevel: worker.playerLevel,
            cityVersion: worker.cityVersion, originalClanId: result.originalClanId, finalClanId: result.finalClanId,
            regata: worker.regata
        }, log: result.log, durationMs: Date.now() - startedAt });
    } catch (error) {
        console.error("[ClanCycle]", error.statusCode || "ERROR", error.message || error);
        return res.status(error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502).json({
            ok: false, operation: "single_worker_leave_rejoin", error: error.message || "cycle failed",
            upstreamStatus: error.statusCode || null, log, durationMs: Date.now() - startedAt
        });
    }
});

router.post("/leader-worker/execute", async (req, res) => {
    const startedAt = Date.now();
    const log = [];
    try {
        const body = req.body || {};
        const workerBody = body.worker || {};
        const leaderBody = body.leader || {};
        const worker = parseWorker(workerBody.localInfoXml || workerBody.LocalInfoXml, workerBody.mGameInfoXml || workerBody.MGameInfoXml);
        const leader = parseWorker(leaderBody.localInfoXml || leaderBody.LocalInfoXml, leaderBody.mGameInfoXml || leaderBody.MGameInfoXml);
        const task = parseLocalTask(body, worker);
        const result = await executeLeaderWorkerFlow(worker, leader, workerBody.playrixHeaders || {}, leaderBody.playrixHeaders || {}, task, log);
        return res.json({
            ok: true,
            operation: "leader_worker_regata_leave_invite_rejoin",
            worker: { cityId: worker.cityId, cityName: worker.cityName, originalClanId: worker.clanId, finalClanId: worker.clanId },
            leader: { cityId: leader.cityId, clanId: leader.clanId, cityName: leader.cityName },
            task: result.task,
            regataBefore: result.before,
            regataAfter: result.after,
            afterVerification: result.afterVerification,
            log,
            durationMs: Date.now() - startedAt
        });
    } catch (error) {
        console.error("[LeaderWorker]", error.statusCode || "ERROR", error.message || error);
        return res.status(error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502).json({
            ok: false, operation: "leader_worker_regata_leave_invite_rejoin",
            error: error.message || "leader worker flow failed", upstreamStatus: error.statusCode || null,
            log, durationMs: Date.now() - startedAt
        });
    }
});

router.post("/leader-worker/action", async (req, res) => {
    const startedAt = Date.now();
    const log = [];
    try {
        const body = req.body || {};
        const workerBody = body.worker || {};
        const leaderBody = body.leader || {};
        const worker = parseWorker(workerBody.localInfoXml || workerBody.LocalInfoXml, workerBody.mGameInfoXml || workerBody.MGameInfoXml);
        const workerHeaders = workerBody.playrixHeaders || {};
        const action = text(body.action || "task").toLowerCase();
        log.push({ stage: "action_received", ok: true, action });
        let result;
        if (action === "task") result = await executeTaskOnly(worker, workerHeaders, parseLocalTask(body, worker), log);
        else if (action === "full") {
            const leader = parseWorker(leaderBody.localInfoXml || leaderBody.LocalInfoXml, leaderBody.mGameInfoXml || leaderBody.MGameInfoXml);
            result = await executeLeaderWorkerFlow(worker, leader, workerHeaders, leaderBody.playrixHeaders || {}, parseLocalTask(body, worker), log);
        }
        else if (action === "leave_rejoin") {
            const leader = parseWorker(leaderBody.localInfoXml || leaderBody.LocalInfoXml, leaderBody.mGameInfoXml || leaderBody.MGameInfoXml);
            const left = await leaveOnly(worker, workerHeaders, log, worker.clanId);
            const joined = await rejoinOnly(worker, leader, workerHeaders, leaderBody.playrixHeaders || {}, log);
            result = { leave: left, rejoin: joined, originalClanId: left.originalClanId, finalClanId: joined.finalClanId };
        }
        else if (action === "leave") {
            const leader = body.leader && (body.leader.localInfoXml || body.leader.LocalInfoXml)
                ? parseWorker(body.leader.localInfoXml || body.leader.LocalInfoXml, body.leader.mGameInfoXml || body.leader.MGameInfoXml)
                : null;
            result = await leaveOnly(worker, workerHeaders, log, leader && leader.clanId);
        }
        else {
            const leader = parseWorker(leaderBody.localInfoXml || leaderBody.LocalInfoXml, leaderBody.mGameInfoXml || leaderBody.MGameInfoXml);
            result = await rejoinOnly(worker, leader, workerHeaders, leaderBody.playrixHeaders || {}, log);
        }
        return res.json({ ok: true, operation: `leader_worker_${action}`, action, worker: { cityId: worker.cityId, originalClanId: worker.clanId, finalClanId: result.finalClanId || worker.clanId }, log, result, durationMs: Date.now() - startedAt });
    } catch (error) {
        console.error("[LeaderWorkerAction]", error.statusCode || "ERROR", error.message || error);
        return res.status(error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502).json({ ok: false, operation: "leader_worker_action", error: error.message || "action failed", upstreamStatus: error.statusCode || null, log, durationMs: Date.now() - startedAt });
    }
});

module.exports = router;
module.exports.parseWorker = parseWorker;

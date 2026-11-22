'use strict';

const express = require('express');
const fetch = require('node-fetch');
const crypto = require('crypto');
const zlib = require('zlib');
const { XMLParser } = require('fast-xml-parser');

const router = express.Router();

/*
 * Rebuilt from the uploaded Clone Town APK / extracted smali.
 * /send-all is the complete path:
 *   bs.xml -> credentials/friends
 *   my.xml -> cards/counters/collection data
 *   build box -> gzip -> AES-128-GCM -> SendBox
 *   decrypt real game response -> return it to Lua
 */

const KEY = Buffer.from('Wucai6oj0sheiX3p', 'utf8');
const SENDBOX = 'https://township.playrix.com/api/1/SendBox?cityId=';

// Playrix may temporarily reject rapid consecutive SendBox requests.
// Keep the normal batch fast while spacing requests enough to avoid bursts.
const CARD_SEND_DELAY_MS = 120;
const CARD_403_RETRY_DELAYS_MS = [1000, 2000];

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: false,
    parseTagValue: false,
    parseAttributeValue: false
});

function arr(v) {
    if (v == null) return [];
    return Array.isArray(v) ? v : [v];
}

function s(v) {
    return v == null ? '' : String(v);
}

function blank(v) {
    return !s(v).trim();
}

function hex(buf) {
    return Buffer.from(buf).toString('hex');
}

function unhex(str) {
    if (!/^[0-9a-fA-F]*$/.test(str) || str.length % 2) {
        throw new Error('invalid hex');
    }
    return Buffer.from(str, 'hex');
}

function qjsonPairs(pairs) {
    const obj = {};
    for (const [key, value] of pairs) obj[key] = value;
    return JSON.stringify(obj);
}

function getBody(req) {
    if (typeof req.body === 'string') {
        try {
            return JSON.parse(req.body);
        } catch (_) {
            return { xml: req.body };
        }
    }
    return req.body || {};
}

function walk(node, fn, seen = new Set()) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    fn(node);

    for (const value of Object.values(node)) {
        if (!value || typeof value !== 'object') continue;
        for (const item of arr(value)) {
            if (item && typeof item === 'object') {
                walk(item, fn, seen);
            }
        }
    }
}

function findNamed(root, names) {
    const wanted = new Set(names);
    let result = null;

    walk(root, node => {
        if (result) return;
        const name = node['@_name'];
        if (name && wanted.has(name)) result = node;
    });

    return result;
}

function valueOf(node) {
    if (!node || typeof node !== 'object') return undefined;
    if (node['@_value'] !== undefined) return node['@_value'];
    if (node['@_v'] !== undefined) return node['@_v'];
    return undefined;
}

function getField(node, names) {
    if (!node || typeof node !== 'object') return undefined;

    for (const name of names) {
        if (node['@_' + name] !== undefined) {
            return node['@_' + name];
        }
    }

    for (const child of arr(node.DataElem)) {
        if (!child || typeof child !== 'object') continue;
        const name = child['@_name'];
        if (name && names.includes(name)) {
            const value = valueOf(child);
            if (value !== undefined) return value;
        }
    }

    return undefined;
}

/* ------------------------------------------------------------
   FRIENDS: bs.xml
------------------------------------------------------------ */

function extractFriends(xml) {
    const doc = parser.parse(xml);
    const friends = [];
    const seen = new Set();

    function add(node) {
        if (!node || typeof node !== 'object') return;

        const id = s(
            node['@_city_id'] ||
            node['@_cityId'] ||
            node['@_friendId'] ||
            node['@_id'] ||
            ''
        ).trim();

        if (!id || seen.has(id)) return;

        const name = s(
            node['@_city_name'] ||
            node['@_cityName'] ||
            node['@_friendName'] ||
            node['@_name'] ||
            ''
        );

        const pic = s(
            node['@_pic'] ||
            node['@_picture'] ||
            node['@_avatar'] ||
            ''
        );

        seen.add(id);
        friends.push({ id, name, pic });
    }

    walk(doc, node => {
        const tag = s(node['@_name']);

        if (/friend/i.test(tag)) {
            for (const child of arr(node.friend)) add(child);
            for (const child of arr(node.DataElem)) add(child);
        }

        if (
            node['@_city_id'] ||
            node['@_cityId'] ||
            node['@_friendId']
        ) {
            add(node);
        }
    });

    return friends;
}

/* ------------------------------------------------------------
   CARDS: my.xml
------------------------------------------------------------ */

function extractCards(xml) {
    const doc = parser.parse(xml);
    const owned = findNamed(doc, [
        'OwnedCards',
        'ownedCards',
        'OwnedCard'
    ]);

    if (!owned) {
        throw new Error('OwnedCards was not found in my.xml');
    }

    const map = new Map();

    walk(owned, node => {
        const cardId = getField(node, [
            'cardId',
            'card_id',
            'CardId',
            'id'
        ]);

        const stock = getField(node, [
            'inStockCount',
            'in_stock_count',
            'InStockCount',
            'stockCount'
        ]);

        if (cardId === undefined || stock === undefined) return;

        const id = s(cardId).trim();
        const count = Number(stock);

        if (!id || !Number.isFinite(count) || count <= 0) return;

        const generated = Number(
            getField(node, [
                'generatedCount',
                'generated_count'
            ]) || 0
        );

        const maxStock = Number(
            getField(node, [
                'maxInStockCount',
                'max_in_stock_count'
            ]) || 0
        );

        const isNew = getField(node, [
            'isNew',
            'is_new'
        ]);

        if (!map.has(id)) {
            map.set(id, {
                cardId: id,
                count: 0,
                generatedCount: Number.isFinite(generated) ? generated : 0,
                isNew: s(isNew || 'false'),
                maxInStockCount: Number.isFinite(maxStock) ? maxStock : 0
            });
        }

        map.get(id).count += count;
    });

    const cards = [...map.values()];
    const totalCopies = cards.reduce((n, c) => n + c.count, 0);

    return {
        cards,
        distinctCards: cards.length,
        totalCopies,
        totalCards: totalCopies
    };
}

/* ------------------------------------------------------------
   my.xml metadata
------------------------------------------------------------ */

function extractMeta(xml) {
    const doc = parser.parse(xml);
    const find = names => {
        let result;
        walk(doc, node => {
            if (result !== undefined) return;
            const name = node['@_name'];
            if (!name || !names.includes(name)) return;
            const value = valueOf(node);
            if (value !== undefined) result = value;
        });
        return result;
    };

    return {
        cityId: find(['cityId', 'city_id']) || null,
        gameId: find(['gameId', 'game_id']) || null,
        townName: find(['townName', 'city_name', 'name']) || null,
        experience: find(['experience']) || null,
        totalSendCards: Number(find(['totalSendCards']) || 0) || 0
    };
}

/* ------------------------------------------------------------
   AUTH / VERSION DATA: bs.xml

   The uploaded bs.xml contains the same values the APK feeds
   into the SendBox request:
     <Version version="..." FVer="..." ... />
     <AWS cityId="..." token="..." />
     PushNotifDeviceInfo also carries bver/fver as fallback.
------------------------------------------------------------ */

function extractGameConfig(bsXml, cardsXml) {
    const version = bsXml.match(
        /<Version\b[^>]*\bversion="([^"]+)"[^>]*\bFVer="([^"]+)"/i
    );

    const aws = bsXml.match(
        /<AWS\b[^>]*\bcityId="([^"]+)"[^>]*\btoken="([^"]+)"[^>]*>/i
    );

    const push = bsXml.match(
        /<PushNotifDeviceInfo\b([^>]*)\/?>(?:<\/PushNotifDeviceInfo>)?/i
    );

    const pushAttrs = push ? push[1] : '';

    const bverMatch = pushAttrs.match(/\bbver="([^"]+)"/i);
    const fverMatch = pushAttrs.match(/\bfver="([^"]+)"/i);

    const cityId = aws ? aws[1] : '';
    const token = aws ? aws[2] : '';
    const bver = version ? version[1] : (bverMatch ? bverMatch[1] : '');
    const fver = version ? version[2] : (fverMatch ? fverMatch[1] : '');

    let ownCityName = 'Township';
    let ownPic = 'ava0';

    const source = String(cardsXml || '') + '\n' + String(bsXml || '');

    const nameMatch = source.match(
        /<Var\s[^>]*name="name"[^>]*v="([^"]+)"/i
    );
    const picMatch = source.match(
        /<Var\s[^>]*name="MyPicture"[^>]*v="([^"]+)"/i
    );

    if (nameMatch && nameMatch[1]) ownCityName = nameMatch[1];
    if (picMatch && picMatch[1]) ownPic = picMatch[1];

    return {
        ownCityId: cityId.trim(),
        ownToken: token.trim(),
        ownCityName,
        ownPic,
        bver: bver.trim(),
        fver: fver.trim(),
        userAgentVersion: bver.trim()
    };
}

function validateConfig(cfg) {
    for (const key of ['ownCityId', 'ownToken', 'bver', 'fver']) {
        if (blank(cfg[key])) {
            throw new Error(
                `SendBox config missing in bs.xml: ${key}`
            );
        }
    }
}

/* ------------------------------------------------------------
   COLLECTION SET
------------------------------------------------------------ */

function collectionRoute(xml, cardId) {
    const match = s(cardId).match(/^card_(\d+)$/i);
    const cardNumber = match ? Number(match[1]) : 1;

    // The APK sends collectionId and setId as two different fields.
    let collectionId = '';
    let x = xml.match(
        /<DataElem\s+name="configId"\s+type="string"\s+value="CardCollections_(\d+)"/i
    );
    if (x && x[1]) collectionId = x[1];

    if (!collectionId) {
        x = xml.match(
            /<DataElem\s+name="pinnedCardCollectionsBalanceId"\s+type="string"\s+value="CardC(\d+)_Balance"/i
        );
        if (x && x[1]) collectionId = x[1];
    }

    if (!collectionId) {
        x = xml.match(
            /<DataElem\s+name="first"\s+type="string"\s*\/?>\s*<DataElem\s+name="second"\s+type="string"\s+value="(\d+)"/i
        );
        if (x && x[1]) collectionId = x[1];
    }

    // This is the APK fallback when no collection identifier is present.
    if (!collectionId) collectionId = '6';

    let setId = 'set_' + String(
        Math.floor((cardNumber - 1) / 10) + 1
    ).padStart(2, '0');

    const block = xml.match(
        /<DataElem\s+name="LastSeenSetProgress"\s+type="dataStore">([\s\S]*?)<\/DataElem>/i
    );
    if (block) {
        const re =
            /<DataElem\s+name="(set_\d+)"\s+type="int"\s+value="(\d+)"\s*\/>/gi;
        let sum = 0;
        let z;
        while ((z = re.exec(block[1]))) {
            sum += Number(z[2]);
            if (cardNumber <= sum) {
                setId = z[1].toLowerCase();
                break;
            }
        }
    }

    return { collectionId, setId };
}

/* ------------------------------------------------------------
   COLLECTION EXPIRATION
------------------------------------------------------------ */

function colEtNow(nowSec = Math.floor(Date.now() / 1000)) {
    const day = 86400;
    const nine = 32400;
    const base = Math.floor(nowSec / day) * day;

    let result = base + nine;

    if (result <= nowSec) {
        result = base + 118800;
    }

    return result;
}

/* ------------------------------------------------------------
   SEED
------------------------------------------------------------ */

function generateSeed() {
    const buffer = crypto.randomBytes(4);
    const n = buffer.readInt32BE(0);
    const unsigned = n >>> 1;
    return 10000 + (unsigned % 90000);
}

/* ------------------------------------------------------------
   EXACT BOX SHAPE FROM APK
------------------------------------------------------------ */

function buildBox(cfg, friend, cardId, collectionId, setId, sendCounter, colEt, seed) {
    const from = qjsonPairs([
        ['city_id', cfg.ownCityId],
        ['friend_city_name', friend.name || ''],
        ['pic', cfg.ownPic || 'ava0']
    ]);

    const box = qjsonPairs([
        ['afg', 3],
        ['box_type', 'collections_send_card'],
        ['card_id', cardId],
        ['col_et', colEt],
        ['col_id', collectionId],
        ['friend_type', 'send_friend'],
        ['from', from],
        ['seed', String(seed)],
        ['sendCounter', sendCounter],
        ['set_id', setId],
        ['to', friend.id],
        ['type', 'box']
    ]);

    return qjsonPairs([
        ['box', box],
        ['cityId', cfg.ownCityId],
        ['to_cityId', friend.id]
    ]);
}

/* ------------------------------------------------------------
   APK: GZIP -> AES-128-GCM
------------------------------------------------------------ */

function encryptPayload(json) {
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8'));
    const iv = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv(
        'aes-128-gcm',
        KEY,
        iv,
        { authTagLength: 16 }
    );

    const encrypted = Buffer.concat([
        cipher.update(gz),
        cipher.final()
    ]);

    const tag = cipher.getAuthTag();

    return {
        body: encrypted,
        tsId: '002' + hex(iv) + hex(tag)
    };
}

/* ------------------------------------------------------------
   APK: AES-128-GCM RESPONSE DECRYPTION
------------------------------------------------------------ */

function decryptResponse(tsId, body) {
    if (!/^002/i.test(tsId) || tsId.length !== 59) {
        throw new Error('response ts-id invalid');
    }

    const iv = unhex(tsId.slice(3, 27));
    const tag = unhex(tsId.slice(27, 59));

    const decipher = crypto.createDecipheriv(
        'aes-128-gcm',
        KEY,
        iv,
        { authTagLength: 16 }
    );

    decipher.setAuthTag(tag);

    let output = Buffer.concat([
        decipher.update(Buffer.from(body)),
        decipher.final()
    ]);

    if (
        output.length >= 2 &&
        output[0] === 0x1f &&
        output[1] === 0x8b
    ) {
        output = zlib.gunzipSync(output);
    }

    return output.toString('utf8');
}

/* ------------------------------------------------------------
   ONE SENDBOX REQUEST
------------------------------------------------------------ */

async function sendOne(cfg, friend, cardId, collectionId, setId, sendCounter) {
    const seed = generateSeed();

    const payload = buildBox(
        cfg,
        friend,
        cardId,
        collectionId,
        setId,
        sendCounter,
        colEtNow(),
        seed
    );

    const encrypted = encryptPayload(payload);

    const url =
        SENDBOX +
        encodeURIComponent(cfg.ownCityId);

    const headers = {
        'Content-Type': 'application/octet-stream',
        'IsNewClanUIEnabled': 'true',
        'User-Agent': `Township/${cfg.userAgentVersion || cfg.bver} (Android 13)`,
        'ts-bp': 'g',
        'ts-bver': cfg.bver,
        'ts-fver': cfg.fver,
        'ts-gpid': 'new',
        'ts-id': encrypted.tsId,
        'ts-token': cfg.ownToken,
        'x-version': cfg.bver
    };

    const response = await fetch(url, {
        method: 'POST',
        headers,
        body: encrypted.body
    });

    const raw = Buffer.from(
        await response.arrayBuffer()
    );

    const responseTsId =
        response.headers.get('ts-id') || '';

    let decoded = '';
    let parsed = null;
    let decryptError = null;

    if (responseTsId && raw.length) {
        try {
            decoded = decryptResponse(
                responseTsId,
                raw
            );

            try {
                parsed = JSON.parse(decoded);
            } catch (_) {
                parsed = null;
            }
        } catch (error) {
            decryptError = error.message;
        }
    }

    const resultObject =
        parsed &&
        parsed.result &&
        typeof parsed.result === 'object'
            ? parsed.result
            : null;

    /* SendBox uses an empty result object as the normal accepted reply here. */
    const serverNoOp =
        Boolean(resultObject) &&
        Object.keys(resultObject).length === 0;
    const accepted =
        response.status >= 200 &&
        response.status < 300 &&
        serverNoOp;

    return {
        cardId,
        collectionId,
        setId,
        sendCounter,
        seed,
        httpStatus: response.status,
        accepted: Boolean(accepted),
        responseTsId,
        response: parsed,
        responseText:
            decoded ||
            (raw.length ? raw.toString('utf8') : ''),
        decryptError
    };
}

async function sendOneWithRetry(cfg, friend, cardId, collectionId, setId, sendCounter) {
    let lastError;

    for (let attempt = 0; attempt <= CARD_403_RETRY_DELAYS_MS.length; attempt++) {
        try {
            const result = await sendOne(
                cfg,
                friend,
                cardId,
                collectionId,
                setId,
                sendCounter
            );

            if (
                result.accepted ||
                result.httpStatus !== 403 ||
                attempt === CARD_403_RETRY_DELAYS_MS.length
            ) {
                return result;
            }

            console.warn('[CARDS] HTTP 403; retrying', {
                cardId,
                attempt: attempt + 1,
                waitMs: CARD_403_RETRY_DELAYS_MS[attempt]
            });
            await sleep(CARD_403_RETRY_DELAYS_MS[attempt]);
        } catch (error) {
            lastError = error;
            if (attempt === CARD_403_RETRY_DELAYS_MS.length) {
                throw error;
            }
            await sleep(CARD_403_RETRY_DELAYS_MS[attempt]);
        }
    }

    throw lastError || new Error('Card send failed');
}

/* ------------------------------------------------------------
   ANALYZE BOTH FILES
------------------------------------------------------------ */

router.post('/analyze-files', (req, res) => {
    try {
        const body = getBody(req);

        const friendsXml =
            body.friendsXml ||
            body.bsXml ||
            body.bs;

        const cardsXml =
            body.cardsXml ||
            body.myXml;

        if (!friendsXml) {
            return res.status(400).json({
                ok: false,
                error: 'friendsXml is missing'
            });
        }

        if (!cardsXml) {
            return res.status(400).json({
                ok: false,
                error: 'cardsXml is missing'
            });
        }

        const friends = extractFriends(friendsXml);
        const inventory = extractCards(cardsXml);
        const meta = extractMeta(cardsXml);
        const config = extractGameConfig(friendsXml, cardsXml);

        return res.json({
            ok: true,
            meta,
            game: {
                cityId: config.ownCityId,
                bver: config.bver,
                fver: config.fver
            },
            friends,
            cards: inventory.cards,
            distinctCards: inventory.distinctCards,
            totalCopies: inventory.totalCopies,
            totalCards: inventory.totalCards
        });
    } catch (error) {
        console.error('[CARDS] analyze-files:', error);
        return res.status(400).json({
            ok: false,
            error: error.message
        });
    }
});

/* ------------------------------------------------------------
   SEND-ALL: COMPLETE OPERATION
------------------------------------------------------------ */

router.post('/send-all', async (req, res) => {
    try {
        const body = getBody(req);

        const friendsXml =
            body.friendsXml ||
            body.bsXml ||
            body.bs;

        const cardsXml =
            body.cardsXml ||
            body.myXml ||
            body.xml;

        if (!friendsXml) {
            return res.status(400).json({
                ok: false,
                error: 'friendsXml/bsXml is missing'
            });
        }

        if (!cardsXml) {
            return res.status(400).json({
                ok: false,
                error: 'cardsXml/myXml is missing'
            });
        }

        /* 1. Read the same auth/version material the APK uses. */
        const cfg = extractGameConfig(
            friendsXml,
            cardsXml
        );

        validateConfig(cfg);

        /* 2. Read friends from bs.xml. */
        const friends = extractFriends(
            friendsXml
        );

        /* 3. Read cards/counter from my.xml. */
        const inventory = extractCards(
            cardsXml
        );

        const meta = extractMeta(
            cardsXml
        );

        /* 4. Resolve selected friend. */
        let friend;

        if (
            body.friend &&
            typeof body.friend === 'object'
        ) {
            friend = {
                id: body.friend.id,
                name: body.friend.name || '',
                pic: body.friend.pic || ''
            };
        } else {
            friend = {
                id:
                    body.friendId ||
                    body.toCityId ||
                    body.to_cityId,
                name:
                    body.friendName ||
                    body.cityName ||
                    '',
                pic:
                    body.friendPic ||
                    body.pic ||
                    ''
            };
        }

        friend.id = s(friend.id).trim();
        friend.name = s(friend.name);
        friend.pic = s(friend.pic);

        if (!friend.id) {
            return res.status(400).json({
                ok: false,
                error: 'friendId is required'
            });
        }

        const known = friends.find(
            item => String(item.id) === String(friend.id)
        );

        if (!known) {
            return res.status(400).json({
                ok: false,
                error:
                    'Selected friend was not found in bs.xml'
            });
        }

        if (!friend.name) friend.name = known.name;
        if (!friend.pic) friend.pic = known.pic;

        /* 5. One request for every distinct owned card. */
        const allIds = inventory.cards
    .map(card => card.cardId)
    .filter(Boolean);

const selectedIds = Array.isArray(body.cardIds)
    ? body.cardIds
        .map(id => s(id).trim())
        .filter(Boolean)
    : null;

const ids = selectedIds
    ? allIds.filter(id => selectedIds.includes(id))
    : allIds;

        if (!ids.length) {
            return res.status(400).json({
                ok: false,
                error: 'No sendable cards found in my.xml'
            });
        }

        const startCounter = Number.isFinite(
            Number(meta.totalSendCards)
        )
            ? Number(meta.totalSendCards)
            : 0;

        const results = [];

        for (let i = 0; i < ids.length; i++) {
            const cardId = ids[i];
            const route = collectionRoute(
                cardsXml,
                cardId
            );
            const sendCounter =
                startCounter + i;

            try {
                console.log('[CARDS] SEND', {
                    cardId,
                    collectionId: route.collectionId,
                    setId: route.setId,
                    friendId: friend.id,
                    sendCounter
                });

                const result = await sendOneWithRetry(
                    cfg,
                    friend,
                    cardId,
                    route.collectionId,
                    route.setId,
                    sendCounter
                );

                results.push(result);

                console.log('[CARDS] RESULT', {
                    cardId: result.cardId,
                    status: result.httpStatus,
                    accepted: result.accepted
                });

                if (result.httpStatus === 403 && !result.accepted) {
                    console.warn('[CARDS] FINAL 403 DETAILS', {
                        cardId: result.cardId,
                        collectionId: result.collectionId,
                        setId: result.setId,
                        sendCounter: result.sendCounter,
                        httpStatus: result.httpStatus
                    });
                }

                if (i < ids.length - 1) {
                    await sleep(CARD_SEND_DELAY_MS);
                }
            } catch (error) {
                results.push({
                    cardId,
                    collectionId: route.collectionId,
                    setId: route.setId,
                    sendCounter,
                    accepted: false,
                    error: error.message
                });
            }
        }

        const accepted = results.filter(
            item => item.accepted === true
        );

        const failed = results.filter(
            item => item.accepted !== true
        );

        /*
         * Important: the response contains the decoded response
         * returned by SendBox for every card. Nothing is fabricated
         * as a success response.
         */
        return res.json({
            ok: failed.length === 0,
            friend,
            game: {
                cityId: cfg.ownCityId,
                bver: cfg.bver,
                fver: cfg.fver
            },
            distinctCards: inventory.distinctCards,
            totalCopies: inventory.totalCopies,
            totalCards: ids.length,
            sentCards: accepted.length,
            failed: failed.length,
            totalSendCardsBefore: startCounter,
            totalSendCardsAfter:
                startCounter + ids.length,
            sentCardIds: accepted.map(
                item => item.cardId
            ),
            forbiddenCards: failed
                .filter(item => item.httpStatus === 403)
                .map(item => ({
                    cardId: item.cardId,
                    collectionId: item.collectionId,
                    setId: item.setId,
                    sendCounter: item.sendCounter,
                    httpStatus: item.httpStatus
                })),
            failedCards: failed,
            results
        });
    } catch (error) {
        console.error('[CARDS] send-all:', error);

        return res.status(400).json({
            ok: false,
            error: error.message
        });
    }
});



/* ------------------------------------------------------------
   FETCHCITY - exact application request path
------------------------------------------------------------ */
function readU32LE(buf, off) {
    return (buf[off] >>> 0) |
        ((buf[off + 1] << 8) >>> 0) |
        ((buf[off + 2] << 16) >>> 0) |
        ((buf[off + 3] << 24) >>> 0);
}

// LZ4 block decoder matching net.jpountz.lz4 fastDecompressor used by the APK.
function lz4DecodeBlock(input, outputSize) {
    const output = Buffer.alloc(outputSize);
    let ip = 0, op = 0;
    while (ip < input.length && op < outputSize) {
        const token = input[ip++];
        let literalLen = token >>> 4;
        if (literalLen === 15) {
            let b;
            do {
                if (ip >= input.length) throw new Error('LZ4 literal length truncated');
                b = input[ip++]; literalLen += b;
            } while (b === 255);
        }
        if (ip + literalLen > input.length || op + literalLen > outputSize) {
            throw new Error('LZ4 literal exceeds buffer');
        }
        input.copy(output, op, ip, ip + literalLen);
        ip += literalLen; op += literalLen;
        if (op >= outputSize) break;
        if (ip + 2 > input.length) throw new Error('LZ4 match offset truncated');
        const offset = input[ip] | (input[ip + 1] << 8); ip += 2;
        if (!offset || offset > op) throw new Error('LZ4 invalid match offset');
        let matchLen = token & 0x0f;
        if (matchLen === 15) {
            let b;
            do {
                if (ip >= input.length) throw new Error('LZ4 match length truncated');
                b = input[ip++]; matchLen += b;
            } while (b === 255);
        }
        matchLen += 4;
        if (op + matchLen > outputSize) throw new Error('LZ4 match exceeds output');
        for (let i = 0; i < matchLen; i++) {
            output[op] = output[op - offset]; op++;
        }
    }
    if (op !== outputSize) throw new Error(`LZ4 size mismatch: ${op} != ${outputSize}`);
    return output;
}

// Constants and stream transform copied from APK class B2/C0387w.
const B2_MASK = 0xffffffff;
const B2_F = 0x2d7;
const B2_MULT = 0x5bd1e995;
const B2_D = 0x396a8;
const B2_E = 0xffffffff;
const B2_E2 = 0xc5eed;
const B2_MAGIC = Buffer.from([0x04, 0x22, 0x4d, 0x18]);
const B2_STAGE_KEY = Buffer.from('775f7628505354364b48304f4a42303478783e524333216b52782a7c2b32355e4f53682e5827264e3e606d394b6649576f7c53326a686263206654643761535a3652426751624c2966573131623c274757274d294e236c6c5e715a7b5d3a62616a406e763959517960283827264532792a3c6e26526a4f656f694f45335b3f494c4f2b3f645340757c5d765649486769767477235f726c6f674c3f72636c4a6b4132563664485f617620753966772456676a25417442472b645245283a6e287449276234373f737a61494e6b6d387b3c376a4c23743b534a3b49275f767256436f7a216f706834702f64756d542836787b33517e266d6d6129252f7e4252636e6f6a795466542e79716e26736b396a3b61793370672b2c63634a473d544575324b2d2a642549552a59324e292e7d7b55505f4e2a783f5a5d5f6c2c5d767e276d7276422975472e7377325025512b7c4e514c603e4966794c77645d2c493f662b69673a6f3873234c524d792824305932567a584245567e51754267527e795a656f682d63434071403e362d567654322c5a53576c557e74682b25307c575f69506c7d4d30756e3f70796471756c607c5a4c607537726d314c3065777a3463392a666e525a463a38283b2625365b476e3e2c4c585739463f51513431283a357376724756237b2733295d322f366c6e5b735964733a7154644268384f79423c235121552551275b642b7225294f424f75795d213d7d6167304750365a7e602b393e724626605f385e7d4e7e583032442948237d614f2930387471783a2c4f26664e707b5224573e294d42654c697c52583a2e7a27354225675d313345662079254b3f7b524170676b7b2e31292c414f5b685579492e6f7c7140705e204d73314937205a75623a61274f3459275f303b586d5a7e764b3d6e4a2377594363636e5e437a4a75343c66356f67795d7d234b3546496c4b6e6e77545f5e6456415a67765d442057497440736c21693d2971786e5768', 'hex');

function b2H(j2, j3) {
    const out = Buffer.alloc(B2_F);
    let jE = (B2_MULT * ((j2 ^ 4) >>> 0)) >>> 0;
    let jE2 = j3 >>> 0;
    for (let i = 0; i < B2_F; i += 4) {
        const jE3 = (B2_MULT * jE2) >>> 0;
        const jE4 = (jE ^ (B2_MULT * ((jE3 ^ (jE3 >>> 24)) >>> 0))) >>> 0;
        const jE5 = (B2_MULT * ((jE4 ^ (jE4 >>> 13)) >>> 0)) >>> 0;
        jE2 = (jE5 ^ (jE5 >>> 15)) >>> 0;
        out[i] = jE2 & 255; out[i + 1] = (jE2 >>> 8) & 255;
        out[i + 2] = (jE2 >>> 16) & 255; out[i + 3] = (jE2 >>> 24) & 255;
    }
    return out;
}

function b2Decode79(raw) {
    if (raw.length < 8) throw new Error('0x79 payload is too short');
    const j2 = raw[1] | (raw[2] << 8) | (raw[3] << 16);
    const len = raw.length >>> 0;
    const iMin = Math.min(len - 8, ((((j2 - ((len ^ B2_E2) >>> 0)) >>> 0) ^ B2_D) >>> 0));
    if (iMin <= 0) throw new Error('0x79 payload has no body');
    const h = b2H(j2, (readU32LE(raw, 4) + 4) >>> 0);
    const out = Buffer.from(raw.subarray(8, iMin + 8));
    out[0] = (out[0] ^ h[0]) & 255;
    for (let i = 1; i < out.length; i++) {
        out[i] = (((out[i] - out[i - 1]) & 255) ^ h[i % B2_F]) & 255;
    }
    return out;
}

function trimTownshipXml(buf) {
    const text = buf.toString('utf8');
    const end = text.indexOf('</root>');
    if (end >= 0) return text.slice(0, end + 7).trim();
    return text.replace(/\0+$/g, '').trim();
}

function decodeFetchCityPacked(raw) {
    if (!raw || !raw.length) throw new Error('FetchCity data is empty');
    let stage = raw;
    if (stage[0] === 0x79) {
        stage = b2Decode79(stage);
        if (stage.subarray(0, 4).equals(B2_MAGIC)) {
            if (stage.length < 8) throw new Error('LZ4 stage header is truncated');
            stage = lz4DecodeBlock(stage.subarray(8), readU32LE(stage, 4));
        }
    } else if (stage[0] === 0x54) {
        const key = B2_STAGE_KEY;
        const limit = Math.min((stage[1] ^ key[0]) | (stage[2] << 8), stage.length - 3);
        const out = Buffer.from(stage.subarray(3));
        if (!out.length) return out;
        out[0] = (out[0] - 84) & 255;
        for (let i = 0; i < limit && i < out.length; i++) {
            if (i > 0) out[i] = (out[i] - out[i - 1]) & 255;
            out[i] = (out[i] ^ key[i % key.length]) & 255;
        }
        stage = out;
    }
    if (stage[0] === 0x1f && stage[1] === 0x8b) stage = zlib.gunzipSync(stage);
    return stage;
}

async function fetchCityFromGame(targetCityId, cityVer, bver, fver) {
    const city = s(targetCityId).trim();
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(city)) throw new Error('invalid target city id');
    if (blank(bver) || blank(fver)) throw new Error('ts-bver and ts-fver are required');
    const requestJson = JSON.stringify({ cityId: '', cityVer: Number(cityVer) || 0, fetchCityId: city, important: true });
    const gz = zlib.gzipSync(Buffer.from(requestJson, 'utf8'));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-128-gcm', KEY, iv, { authTagLength: 16 });
    const encrypted = Buffer.concat([cipher.update(gz), cipher.final()]);
    const tag = cipher.getAuthTag();
    const tsId = '002' + hex(iv) + hex(tag);
    const response = await fetch('https://township.playrix.com/api/1/FetchCity?cityId=' + encodeURIComponent(city), {
        method: 'POST',
        headers: {
            'Accept-Encoding': 'identity',
            'Content-Type': 'application/octet-stream',
            'User-Agent': 'okhttp/4.9.0',
            'ts-bp': 'i',
            'ts-bver': s(bver),
            'ts-fver': s(fver),
            'ts-gpid': 'new',
            'ts-id': tsId
        },
        body: encrypted
    });
    const body = Buffer.from(await response.arrayBuffer());
    if (response.status < 200 || response.status >= 300) throw new Error('FetchCity HTTP ' + response.status + ': ' + body.toString('utf8').slice(0,300));
    const responseTsId = response.headers.get('ts-id') || '';
    if (!/^002/.test(responseTsId) || responseTsId.length !== 59) throw new Error('FetchCity response ts-id invalid');
    const plain = decryptResponse(responseTsId, body);
    const result = JSON.parse(plain).result || {};
    if (!result.data) throw new Error('FetchCity result.data is empty');
    let packed = Buffer.from(result.data, 'base64');
    packed = decodeFetchCityPacked(packed);
    if (packed[0] === 0x1f && packed[1] === 0x8b) packed = zlib.gunzipSync(packed);
    const xml = packed.toString('utf8').replace(/<\/root>[\s\S]*$/, '</root>').trim();
    if (!xml.startsWith('<root')) throw new Error('FetchCity response is not Township XML');
    return { xml, cityVer: result.cityVer ?? null };
}

router.post('/fetch-city', async (req, res) => {
    try {
        const body = getBody(req);
        const result = await fetchCityFromGame(
            body.fetchCityId || body.cityId || body.targetCityId,
            body.cityVer,
            body.bver || body.tsBver,
            body.fver || body.tsFver
        );
        return res.json({ ok: true, xml: result.xml, cityVer: result.cityVer });
    } catch (error) {
        console.error('[CARDS] fetch-city:', error);
        return res.status(400).json({ ok: false, error: error.message });
    }
});

router.get('/health', (_req, res) => {
    res.json({
        ok: true,
        service: 'cardsApi',
        sendBox: SENDBOX
    });
});

module.exports = router;

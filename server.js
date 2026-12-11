const express = require("express");
const fetch = require("node-fetch");
const session = require("express-session");

const app = express();

const view = require("./view");
const api = require("./api");
const cardsApi = require("./cardsApi");

// ============================================================
// FILES API - رفع ملفات Lua إلى السيرفر
// ============================================================

const filesApi = require("./filesApi");

// ============================================================
// BSXML Standalone Pipeline
// ============================================================

const pipeline = require("./pipeline");

// ============================================================
// XML Transfer API
// ============================================================

const xmlTransferApi = require("./xmlTransferApi");

const { supabase } = require("./supabase");

const mGameInfoDecoder = require("./mGameInfoDecoder");
const mGameInfoEditor = require("./mGameInfoEditor");

const fetchCity = require("./fetchCity");
const fetchCity2 = require("./fetchCity2");
const cityCache = require("./cityCache");
const clanCycleApi = require("./clanCycleApi");

const PORT = process.env.PORT || 3000;

const SECRET =
    process.env.SERVER_SECRET ||
    "MY_SECRET_123";

// ============================================================
// Middleware
// ============================================================

app.use(
    express.urlencoded({
        extended: true
    })
);

app.use(
    express.json({
        limit: "25mb"
    })
);

app.use(
    session({
        secret:
            process.env.SESSION_SECRET ||
            "BS_ADMIN_SECRET",

        resave: false,

        saveUninitialized: false
    })
);

// ============================================================
// الواجهات
// ============================================================

app.use(
    "/",
    view
);

app.use(
    "/api",
    api
);

app.use(
    "/api/cards",
    cardsApi
);

// ============================================================
// FILES API
// ============================================================
//
// Lua يرسل الملفات إلى:
//
// POST /api/files/upload
//
// والسيرفر يحفظها داخل:
//
// ./uploads/<deviceid>/
//
// ============================================================

app.use(
    "/api/files",
    filesApi
);

// ============================================================
// Single-worker clan leave/rejoin cycle
// ============================================================
//
// POST /api/clan-cycle/execute
// يستقبل LocalInfo.xml وmGameInfo.xml لعامل واحد، ثم ينفذ:
// RemoveClanMember -> تحقق -> AddClanMember -> تحقق.
// ============================================================

app.use(
    "/api/clan-cycle",
    clanCycleApi
);

// ============================================================
// BSXML Standalone Processing
// ============================================================

app.post(
    "/api/bsxml/process",
    async (req, res) => {

        try {

            const myXml =
                req.body &&
                req.body.myXml;

            const friendXml =
                req.body &&
                req.body.friendXml;

            // ------------------------------------------------
            // التأكد من وجود XML الأول
            // ------------------------------------------------

            if (
                typeof myXml !== "string" ||
                !myXml.trim()
            ) {

                return res.status(400).json({

                    ok: false,

                    error:
                        "myXml is required"

                });
            }

            // ------------------------------------------------
            // التأكد من وجود XML الثاني
            // ------------------------------------------------

            if (
                typeof friendXml !== "string" ||
                !friendXml.trim()
            ) {

                return res.status(400).json({

                    ok: false,

                    error:
                        "friendXml is required"

                });
            }

            console.log(
                "[BSXML] POST /api/bsxml/process"
            );

            console.log(
                "[BSXML] myXml length:",
                myXml.length
            );

            console.log(
                "[BSXML] friendXml length:",
                friendXml.length
            );

            // ------------------------------------------------
            // تشغيل Pipeline
            // ------------------------------------------------

            const result =
                await Promise.resolve(
                    pipeline.applyDesban(
                        myXml,
                        friendXml
                    )
                );

            // ------------------------------------------------
            // التحقق من النتيجة
            // ------------------------------------------------

            if (
                !result ||
                result.ok === false
            ) {

                console.error(
                    "[BSXML] Processing failed"
                );

                return res.status(422).json({

                    ok: false,

                    error:
                        "XML processing failed",

                    log:
                        result &&
                        result.log
                            ? result.log
                            : [],

                    stages:
                        result &&
                        result.stages
                            ? result.stages
                            : []

                });
            }

            // ------------------------------------------------
            // نجاح
            // ------------------------------------------------

            console.log(
                "[BSXML] Processing completed successfully"
            );

            return res.status(200).json({

                ok: true,

                xml:
                    result.xml,

                log:
                    result.log || [],

                stages:
                    result.stages || []

            });

        } catch (e) {

            console.error(
                "[BSXML] Processing error:",
                e
            );

            return res.status(500).json({

                ok: false,

                error:
                    "Internal server error",

                message:
                    e.message

            });
        }
    }
);

// ============================================================
// XML Transfer API
// ============================================================

app.use(
    "/api/xml-transfer",
    xmlTransferApi
);

// ============================================================
// FetchCity Proxy
// ============================================================

console.log(
    "[FetchCity] module loaded"
);

app.use(
    "/api",
    fetchCity
);

app.use(
    "/api2",
    fetchCity2
);

// ============================================================
// City Cache
// ============================================================

app.use(
    "/api",
    cityCache
);

// ============================================================
// Decode
// ============================================================

app.use(
    "/api/decode",
    express.raw({
        type: "application/octet-stream",
        limit: "50mb"
    })
);

app.post(
    "/api/decode",
    (req, res) => {

        try {

            const decoded =
                mGameInfoDecoder.decodeFile(
                    req.body
                );

            res.set(
                "Content-Type",
                "application/octet-stream"
            );

            return res.send(
                decoded
            );

        } catch (e) {

            console.error(
                "Decode error:",
                e
            );

            return res.status(400).send(
                "Decode error: " +
                e.message
            );
        }
    }
);

// ============================================================
// Edit
// ============================================================

app.use(
    "/api/edit",
    express.raw({
        type: "application/octet-stream",
        limit: "50mb"
    })
);

app.post(
    "/api/edit",
    (req, res) => {

        try {

            const editsText =
                req.query.edits;

            if (!editsText) {

                return res.status(400).send(
                    "Missing edits"
                );
            }

            let edits;

            try {

                edits =
                    JSON.parse(
                        editsText
                    );

            } catch (e) {

                console.error(
                    "Invalid edits JSON:",
                    e
                );

                return res.status(400).send(
                    "Invalid edits JSON"
                );
            }

            const edited =
                mGameInfoEditor.applyEdits(
                    req.body,
                    edits
                );

            res.set(
                "Content-Type",
                "application/octet-stream"
            );

            return res.send(
                edited
            );

        } catch (e) {

            console.error(
                "Edit error:",
                e
            );

            return res.status(400).send(
                "Edit error: " +
                e.message
            );
        }
    }
);

// ============================================================
// Check Key
// ============================================================

app.get(
    "/api/check",
    async (req, res) => {

        try {

            const key =
                req.query.key;

            const deviceid =
                req.query.deviceid;

            if (!key || !deviceid) {

                return res.json({
                    status: "invalid"
                });
            }

            const {
                data: item,
                error
            } = await supabase
                .from("keys")
                .select("*")
                .eq("key", key)
                .single();

            if (error || !item) {

                return res.json({
                    status: "invalid"
                });
            }

            if (
                item.status === "banned"
            ) {

                return res.json({
                    status: "banned"
                });
            }

            if (!item.deviceid) {

                const {
                    error: updateError
                } = await supabase
                    .from("keys")
                    .update({
                        deviceid
                    })
                    .eq("key", key)
                    .is(
                        "deviceid",
                        null
                    );

                if (updateError) {

                    return res.json({
                        status: "invalid"
                    });
                }

            } else if (
                item.deviceid !== deviceid
            ) {

                return res.json({
                    status: "another_device"
                });
            }

            const now =
                new Date();

            const expire =
                new Date(
                    item.expireat
                );

            if (expire <= now) {

                await supabase
                    .from("keys")
                    .update({
                        status: "expired"
                    })
                    .eq("key", key);

                return res.json({
                    status: "expired"
                });
            }

            const diff =
                expire.getTime() -
                now.getTime();

            const days =
                Math.floor(
                    diff /
                    (
                        1000 *
                        60 *
                        60 *
                        24
                    )
                );

            const hours =
                Math.floor(
                    (
                        diff /
                        (
                            1000 *
                            60 *
                            60
                        )
                    ) % 24
                );

            const minutes =
                Math.floor(
                    (
                        diff /
                        (
                            1000 *
                            60
                        )
                    ) % 60
                );

            return res.json({

                status: "active",

                name:
                    item.name,

                days,

                hours,

                minutes

            });

        } catch (e) {

            console.error(
                "Check error:",
                e
            );

            return res.status(500).json({
                status: "error"
            });
        }
    }
);

// ============================================================
// Script
// ============================================================

app.get(
    "/script",
    async (req, res) => {

        if (
            req.query.key !==
            "12345"
        ) {

            return res.send(
                "DENIED"
            );
        }

        if (
            req.headers["x-secret"] !==
            SECRET
        ) {

            return res.send(
                "تم سحب معلومات جهازك بنجاح🤣🤣"
            );
        }

        try {

            const response =
                await fetch(
                    "https://pastebin.com/raw/JnWRrGcn"
                );

            const script =
                await response.text();

            if (
                !script ||
                script.length < 10
            ) {

                return res.send(
                    "ERROR"
                );
            }

            return res.send(
                script
            );

        } catch (e) {

            console.log(e);

            return res.send(
                "ERROR"
            );
        }
    }
);

// ============================================================
// Health
// ============================================================

app.get(
    "/health",
    (req, res) => {

        res.json({
            status: "ok"
        });

    }
);

// ============================================================
// تشغيل السيرفر
// ============================================================

// Health check for Render and Cloudflare Cron
app.get("/health", (_req, res) => {
    res.status(200).json({
        ok: true,
        service: "loader-server"
    });
});

app.listen(
    PORT,
    "0.0.0.0",
    () => {

        console.log(
            `Server running on port ${PORT}`
        );

        // ----------------------------------------------------
        // FILES
        // ----------------------------------------------------

        console.log(
            "[FILES] POST /api/files/upload"
        );

        // ----------------------------------------------------
        // BSXML
        // ----------------------------------------------------

        console.log(
            "[BSXML] POST /api/bsxml/process"
        );

        // ----------------------------------------------------
        // XML Transfer
        // ----------------------------------------------------

        console.log(
            "[XML Transfer] POST /api/xml-transfer/merge"
        );

        console.log(
            "[XML Transfer] GET /api/xml-transfer/status"
        );

        // ----------------------------------------------------
        // FetchCity
        // ----------------------------------------------------

        console.log(
            "[FetchCity] POST /api/fetch-city"
        );

        // ----------------------------------------------------
        // FetchCity2
        // ----------------------------------------------------

        console.log(
            "[FetchCity2] POST /api2/fetch-city"
        );

    }
);

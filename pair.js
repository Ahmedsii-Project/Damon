import express from "express";
import fs from "fs-extra";
import path from "path";
import pino from "pino";
import NodeCache from "node-cache";
import { Boom } from "@hapi/boom";
import {
    makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers
} from "@whiskeysockets/baileys";

const router = express.Router();

const AUTH_PATH = "./auth_info_baileys";
const CREDS_FILE = path.join(AUTH_PATH, "creds.json");
const BASE_PAIR_DIR = "./sessions_temp";
const logger = pino({ level: "silent" });

fs.ensureDirSync(AUTH_PATH);
fs.ensureDirSync(BASE_PAIR_DIR);

async function getCredsInfo() {
    await fs.ensureDir(AUTH_PATH);
    const exists = await fs.pathExists(CREDS_FILE);
    if (!exists) {
        return { exists: false, path: CREDS_FILE, size: 0, updatedAt: null };
    }
    const stat = await fs.stat(CREDS_FILE);
    return {
        exists: true,
        path: CREDS_FILE,
        size: stat.size,
        updatedAt: stat.mtime.toISOString()
    };
}

function parseIncomingCreds(req) {
    if (Buffer.isBuffer(req.body)) {
        return JSON.parse(req.body.toString("utf8").trim());
    }
    if (typeof req.body === "string") {
        return JSON.parse(req.body.trim());
    }
    if (req.body && typeof req.body === "object") {
        if (typeof req.body.creds === "string") return JSON.parse(req.body.creds);
        if (req.body.creds && typeof req.body.creds === "object") return req.body.creds;
        if (Object.keys(req.body).length > 0) return req.body;
    }
    throw new Error("بيانات creds.json غير صالحة");
}

router.get("/", async (req, res) => {
    const rawNum = req.query.number;

    if (!rawNum) {
        const creds = await getCredsInfo();
        return res.status(200).json({
            status: "online",
            service: "Damon Browser-Style Pair Service",
            credsExists: creds.exists
        });
    }

    const cleanNum = String(rawNum).replace(/[^0-9]/g, "");
    if (!cleanNum || cleanNum.length < 7) {
        return res.status(400).send({ error: "رقم الهاتف غير صالح" });
    }

    const customCode = req.query.code ? String(req.query.code).trim() : null;
    const customMsg = req.query.msg
        ? decodeURIComponent(String(req.query.msg).replace(/\\n/g, "\n"))
        : null;

    const sessionDir = path.join(BASE_PAIR_DIR, `browser_pair_${cleanNum}_${Date.now()}`);
    await fs.ensureDir(sessionDir);

    const msgRetryCounterCache = new NodeCache({ stdTTL: 0, checkperiod: 0 });
    const userDevicesCache = new NodeCache({ stdTTL: 0, checkperiod: 0 });

    let sock = null;
    let codeSent = false;
    let credsSent = false;
    let closed = false;

    const cleanup = async () => {
        if (closed) return;
        closed = true;
        try {
            if (sock?.end) sock.end(undefined);
            else if (sock?.ws?.close) sock.ws.close();
        } catch {}
        await delay(1000);
        try {
            await fs.remove(sessionDir);
        } catch {}
    };

    const connectBrowserPair = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`🌐 Browser pair v${version.join(".")} (latest: ${isLatest}) -> ${cleanNum}`);

        sock = makeWASocket({
            version: version || [2, 3000, 1033959288],
            logger,
            printQRInTerminal: false,
            browser: Browsers.macOS("Safari"),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    pino({ level: "fatal" }).child({ level: "fatal" })
                )
            },
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            msgRetryCounterCache,
            userDevicesCache,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
            retryRequestDelayMs: 250,
            maxRetries: 5
        });

        sock.ev.on("creds.update", saveCreds);

        if (!sock.authState.creds.registered && !codeSent) {
            await delay(3000);
            try {
                const rawCode = customCode
                    ? await sock.requestPairingCode(cleanNum, customCode)
                    : await sock.requestPairingCode(cleanNum);

                const code = String(rawCode || "").trim();
                const cleanedCode = code.replace(/[^A-Z0-9]/gi, "");

                if (!cleanedCode || cleanedCode.length < 6) {
                    throw new Error(`Invalid pairing code: "${code}"`);
                }

                codeSent = true;
                console.log(`✅ Browser pairing code generated for ${cleanNum}: ${code}`);
                if (!res.headersSent) {
                    res.send({ code });
                }
            } catch (err) {
                console.log("❌ Browser requestPairingCode failed:", err?.message || err);
                if (!res.headersSent) {
                    res.status(500).send({
                        error: "فشل توليد كود الربط، راجع اللوج وحاول مرة أخرى"
                    });
                }
                await cleanup();
                return;
            }
        }

        sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
            if (connection === "open" && !credsSent) {
                credsSent = true;
                try {
                    console.log("✅ Browser paired open for:", cleanNum);
                    await delay(8000);

                    const credsPath = path.join(sessionDir, "creds.json");
                    if (!await fs.pathExists(credsPath)) {
                        throw new Error("creds.json not found");
                    }

                    const credsBuffer = await fs.readFile(credsPath);
                    const userJid = sock?.user?.id
                        ? sock.user.id.split(":")[0] + "@s.whatsapp.net"
                        : `${cleanNum}@s.whatsapp.net`;

                    await sock.sendMessage(userJid, {
                        document: credsBuffer,
                        mimetype: "application/json",
                        fileName: "creds.json"
                    });

                    await sock.sendMessage(userJid, {
                        text:
                            customMsg ||
                            "✅ تم الربط بنجاح\n📁 تم إرسال ملف الجلسة (creds.json) إلى خاصك"
                    });

                    await delay(2000);
                    console.log("✅ creds.json sent to:", userJid);
                } catch (err) {
                    console.log("❌ Error sending creds.json:", err?.message || err);
                } finally {
                    await cleanup();
                }
            }

            if (connection === "close") {
                const statusCode =
                    new Boom(lastDisconnect?.error)?.output?.statusCode ||
                    lastDisconnect?.error?.output?.statusCode;

                if (statusCode === DisconnectReason.restartRequired && !credsSent) {
                    console.log("🔄 Restart required after pairing, reconnecting...");
                    connectBrowserPair().catch((err) => {
                        console.log("❌ Reconnect error:", err?.message || err);
                    });
                    return;
                }

                console.log("⚠️ Pair socket closed:", statusCode || "unknown");
                if (!res.headersSent && !codeSent) {
                    res.status(500).send({ error: "انقطع الاتصال قبل توليد الكود" });
                }
                if (!credsSent) {
                    await cleanup();
                }
            }
        });
    };

    try {
        await connectBrowserPair();
        setTimeout(() => {
            if (!closed) {
                console.log("⏱️ Pair timeout cleanup for:", cleanNum);
                cleanup();
            }
        }, 3 * 60 * 1000);
    } catch (err) {
        console.log("❌ Pair handler error:", err?.message || err);
        if (!res.headersSent) {
            res.status(500).send({ error: "حدث خطأ أثناء معالجة طلب الربط" });
        }
        await cleanup();
    }
});

router.get("/creds", async (req, res) => {
    try {
        const creds = await getCredsInfo();
        return res.status(200).json({ success: true, creds });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.get("/creds/download", async (req, res) => {
    try {
        const creds = await getCredsInfo();
        if (!creds.exists) {
            return res.status(404).json({ success: false, error: "ملف creds.json غير موجود" });
        }
        return res.download(CREDS_FILE, "creds.json");
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post(
    "/creds",
    express.raw({ type: ["application/json", "text/plain", "application/octet-stream"], limit: "5mb" }),
    async (req, res) => {
        try {
            const parsed = parseIncomingCreds(req);
            await fs.ensureDir(AUTH_PATH);
            await fs.writeJson(CREDS_FILE, parsed, { spaces: 2 });
            const creds = await getCredsInfo();
            return res.status(200).json({
                success: true,
                message: "تم حفظ ملف creds.json بنجاح",
                creds
            });
        } catch (err) {
            return res.status(400).json({ success: false, error: err.message });
        }
    }
);

router.delete("/creds", async (req, res) => {
    try {
        const exists = await fs.pathExists(CREDS_FILE);
        if (exists) await fs.remove(CREDS_FILE);
        return res.status(200).json({
            success: true,
            message: exists ? "تم حذف ملف creds.json" : "ملف creds.json غير موجود"
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

export default router;

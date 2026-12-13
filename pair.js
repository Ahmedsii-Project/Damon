import express from "express";
import fs from "fs-extra";
import path from "path";
import pino from "pino";
import { Boom } from "@hapi/boom";
import makeWASocket, {
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    delay,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    Browsers
} from "@whiskeysockets/baileys";

const router = express.Router();

const AUTH_PATH = "./auth_info_baileys";
const CREDS_FILE = path.join(AUTH_PATH, "creds.json");
const BASE_PAIR_DIR = "./sessions_temp";
const DEFAULT_PAIR_CODE = "DAMON249";
const PAIR_TIMEOUT_MS = 5 * 60 * 1000;
const FALLBACK_VERSION = [2, 3000, 1027934701];

const logger = pino({ level: "silent" });
const keyStoreLogger = pino({ level: "fatal" }).child({ level: "fatal" });

fs.ensureDirSync(AUTH_PATH);
fs.ensureDirSync(BASE_PAIR_DIR);

let WA_VERSION = FALLBACK_VERSION;
let versionRefreshPromise = null;

async function refreshWaVersion(force = false) {
    if (!force && Array.isArray(WA_VERSION) && WA_VERSION.length) {
        return WA_VERSION;
    }
    if (versionRefreshPromise) return versionRefreshPromise;

    versionRefreshPromise = (async () => {
        try {
            const { version } = await fetchLatestBaileysVersion();
            if (Array.isArray(version) && version.length) {
                WA_VERSION = version;
                console.log("✅ Baileys version:", WA_VERSION);
            }
        } catch (err) {
            console.log("⚠️ Using WA version:", err?.message || err);
        } finally {
            versionRefreshPromise = null;
        }
        return WA_VERSION;
    })();

    return versionRefreshPromise;
}

refreshWaVersion(true);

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
    let raw;
    if (Buffer.isBuffer(req.body)) {
        raw = req.body.toString("utf8").trim();
    } else if (typeof req.body === "string") {
        raw = req.body.trim();
    } else if (req.body && typeof req.body === "object") {
        if (typeof req.body.creds === "string") raw = req.body.creds;
        else if (req.body.creds && typeof req.body.creds === "object") return req.body.creds;
        else if (Object.keys(req.body).length > 0) return req.body;
    }
    if (!raw) throw new Error("بيانات creds.json غير صالحة");
    try {
        return JSON.parse(raw);
    } catch {
        throw new Error("JSON غير صالح في creds.json");
    }
}

router.get("/", async (req, res) => {
    const rawNum = req.query.number;

    if (!rawNum) {
        const creds = await getCredsInfo();
        return res.status(200).json({
            status: "online",
            service: "Damon Pair Service",
            credsExists: creds.exists
        });
    }

    const cleanNum = String(rawNum).replace(/[^0-9]/g, "");
    if (!cleanNum || cleanNum.length < 7) {
        return res.status(400).send({ error: "رقم الهاتف غير صالح" });
    }

    const requestedCode = req.query.code
        ? String(req.query.code).trim().toUpperCase().replace(/[^A-Z0-9]/g, "")
        : DEFAULT_PAIR_CODE;
    const customCode = requestedCode.length === 8 ? requestedCode : DEFAULT_PAIR_CODE;

    let customMsg = null;
    if (req.query.msg) {
        try {
            customMsg = String(req.query.msg).replace(/\\n/g, "\n");
        } catch {
            customMsg = null;
        }
    }

    const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const sessionDir = path.join(BASE_PAIR_DIR, `pair_${cleanNum}_${uniqueSuffix}`);
    await fs.ensureDir(sessionDir);

    const msgRetryCounterCache = new Map();
    const userDevicesCache = new Map();

    let sock = null;
    let saveCredsFn = null;
    let codeRequestInFlight = false;
    let codeSent = false;
    let credsDispatching = false;
    let credsSent = false;
    let closed = false;
    let pairTimeout = null;
    let codeFallbackTimer = null;
    let socketGeneration = 0;

    const clearTimers = () => {
        if (pairTimeout) {
            clearTimeout(pairTimeout);
            pairTimeout = null;
        }
        if (codeFallbackTimer) {
            clearTimeout(codeFallbackTimer);
            codeFallbackTimer = null;
        }
    };

    const closeSocketInstance = async (targetSock) => {
        if (!targetSock) return;
        try {
            if (targetSock?.ev?.removeAllListeners) {
                targetSock.ev.removeAllListeners("connection.update");
                targetSock.ev.removeAllListeners("creds.update");
            }
            if (typeof targetSock.end === "function") {
                await Promise.resolve(targetSock.end(undefined));
            } else if (targetSock?.ws?.close) {
                targetSock.ws.close();
            }
        } catch {}
    };

    const cleanup = async () => {
        if (closed) return;
        closed = true;
        clearTimers();
        await closeSocketInstance(sock);
        sock = null;
        await delay(900);
        try {
            await fs.remove(sessionDir);
        } catch {}
    };

    const generatePairCodeSafe = async (socketInstance, genId) => {
        if (closed || codeSent || codeRequestInFlight || genId !== socketGeneration) return;
        if (!socketInstance || socketInstance.authState?.creds?.registered) return;

        codeRequestInFlight = true;
        try {
            await delay(1200);
            if (closed || codeSent || genId !== socketGeneration) return;

            let rawCode;
            try {
                rawCode = await socketInstance.requestPairingCode(cleanNum, customCode);
            } catch {
                rawCode = await socketInstance.requestPairingCode(cleanNum);
            }

            if (closed || codeSent || genId !== socketGeneration) return;

            const code = String(rawCode || "").trim();
            const cleanedCode = code.replace(/[^A-Z0-9]/gi, "");
            if (!cleanedCode || cleanedCode.length < 6) {
                throw new Error(`Invalid pairing code: "${code}"`);
            }

            codeSent = true;
            console.log(`✅ Pairing code generated for ${cleanNum}: ${code}`);
            if (!res.headersSent) {
                res.status(200).send({ code });
            }
        } catch (err) {
            console.log("❌ requestPairingCode failed:", err?.message || err);
            if (!res.headersSent) {
                res.status(500).send({
                    error: err?.message || "فشل توليد كود الربط، راجع اللوج وحاول مرة أخرى"
                });
            }
            await cleanup();
        } finally {
            codeRequestInFlight = false;
        }
    };

    const deliverCredsAndFinish = async (socketInstance) => {
        if (closed || credsSent || credsDispatching) return;
        credsDispatching = true;

        try {
            if (typeof saveCredsFn === "function") {
                await Promise.resolve(saveCredsFn());
            }

            await delay(6000);
            if (closed) return;

            if (typeof saveCredsFn === "function") {
                await Promise.resolve(saveCredsFn());
            }

            const credsPath = path.join(sessionDir, "creds.json");
            if (!(await fs.pathExists(credsPath))) {
                throw new Error("creds.json not found");
            }

            const credsBuffer = await fs.readFile(credsPath);
            JSON.parse(credsBuffer.toString("utf8"));

            const userJid = socketInstance?.user?.id
                ? socketInstance.user.id.split(":")[0] + "@s.whatsapp.net"
                : `${cleanNum}@s.whatsapp.net`;

            await socketInstance.sendMessage(userJid, {
                document: credsBuffer,
                mimetype: "application/json",
                fileName: "creds.json"
            });

            await socketInstance.sendMessage(userJid, {
                text:
                    customMsg ||
                    "✅ تم الربط بنجاح\n📁 تم إرسال ملف الجلسة (creds.json) إلى خاصك"
            });

            await delay(2500);
            credsSent = true;
            console.log("✅ creds.json sent to:", userJid);
            await cleanup();
        } catch (err) {
            console.log("❌ Error sending creds.json:", err?.message || err);
            credsDispatching = false;
        }
    };

    const connectPair = async () => {
        if (closed) return;

        const currentGen = ++socketGeneration;
        if (codeFallbackTimer) {
            clearTimeout(codeFallbackTimer);
            codeFallbackTimer = null;
        }

        const prevSock = sock;
        sock = null;
        await closeSocketInstance(prevSock);
        if (closed || currentGen !== socketGeneration) return;

        const version = await refreshWaVersion(false);
        if (closed || currentGen !== socketGeneration) return;

        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        saveCredsFn = saveCreds;

        const nextSock = makeWASocket({
            version,
            logger,
            printQRInTerminal: false,
            browser: Browsers.ubuntu("Chrome"),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, keyStoreLogger)
            },
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            msgRetryCounterCache,
            userDevicesCache,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            retryRequestDelayMs: 250,
            maxRetries: 5
        });

        sock = nextSock;

        nextSock.ev.on("creds.update", async () => {
            try {
                await Promise.resolve(saveCreds());
            } catch {}
        });

        nextSock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
            if (closed || currentGen !== socketGeneration) return;

            if (
                (connection === "connecting" || qr) &&
                !nextSock.authState?.creds?.registered &&
                !codeSent &&
                !codeRequestInFlight
            ) {
                generatePairCodeSafe(nextSock, currentGen);
            }

            if (connection === "open") {
                console.log("✅ Paired open for:", cleanNum);
                await deliverCredsAndFinish(nextSock);
            }

            if (connection === "close") {
                const statusCode =
                    new Boom(lastDisconnect?.error)?.output?.statusCode ||
                    lastDisconnect?.error?.output?.statusCode;

                if (statusCode === DisconnectReason.restartRequired && !credsSent && !closed) {
                    console.log("🔄 Restart required after pairing, reconnecting...");
                    try {
                        await Promise.resolve(saveCreds());
                    } catch {}
                    connectPair().catch((err) => {
                        console.log("❌ Reconnect error:", err?.message || err);
                    });
                    return;
                }

                console.log("⚠️ Pair socket closed:", statusCode || "unknown");
                if (!res.headersSent && !codeSent) {
                    res.status(500).send({ error: "انقطع الاتصال قبل توليد الكود" });
                }
                if (!credsSent && !credsDispatching) {
                    await cleanup();
                }
            }
        });

        codeFallbackTimer = setTimeout(() => {
            if (
                !closed &&
                currentGen === socketGeneration &&
                !codeSent &&
                !codeRequestInFlight &&
                !nextSock.authState?.creds?.registered
            ) {
                generatePairCodeSafe(nextSock, currentGen);
            }
        }, 1800);
    };

    try {
        await connectPair();

        pairTimeout = setTimeout(() => {
            if (!closed && !credsSent && !credsDispatching) {
                console.log("⏱️ Pair timeout cleanup for:", cleanNum);
                cleanup();
            }
        }, PAIR_TIMEOUT_MS);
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

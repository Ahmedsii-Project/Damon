import express from "express";
import fs from "fs-extra";
import path from "path";
import { fileURLToPath } from "url";
import pino from "pino";
import Boom from "@hapi/boom";
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason
} from "@whiskeysockets/baileys";

const router = express.Router();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SESSIONS_PATH = path.join(__dirname, "sessions_temp");
const AUTH_INFO_PATH = path.join(__dirname, "auth_info_baileys");

fs.ensureDirSync(SESSIONS_PATH);
fs.ensureDirSync(AUTH_INFO_PATH);

const activeSockets = new Map();

async function cleanupSession(id) {
    const sessionPath = path.join(SESSIONS_PATH, id);
    const authPath = path.join(AUTH_INFO_PATH, id);
    const qrFile = path.join(SESSIONS_PATH, `${id}.json`);

    try {
        if (activeSockets.has(id)) {
            const sock = activeSockets.get(id);
            try {
                await sock.end(undefined);
            } catch {}
            activeSockets.delete(id);
        }

        await fs.remove(sessionPath);
        await fs.remove(authPath);
        await fs.remove(qrFile);
        console.log(`Session ${id} cleaned up successfully.`);
    } catch (err) {
        console.error(`Error cleaning up session ${id}:`, err);
    }
}

async function startSock(sessionId) {
    const { state, saveCreds } = await useMultiFileAuthState(
        path.join(AUTH_INFO_PATH, sessionId)
    );
    const logger = pino({ level: "silent" });

    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        logger,
        browser: ["Damon Pair Service", "Chrome", "1.0"]
    });

    activeSockets.set(sessionId, sock);

    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            const qrPath = path.join(SESSIONS_PATH, `${sessionId}.json`);
            await fs.writeJson(qrPath, { qr }, { flag: "w" });
        }

        if (connection === "close") {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`Connection closed. Reconnecting: ${shouldReconnect}`);

            if (shouldReconnect) {
                startSock(sessionId).catch((err) => {
                    console.error(`Reconnect error for ${sessionId}:`, err);
                });
            } else {
                await cleanupSession(sessionId);
            }
        }
    });

    sock.ev.on("creds.update", saveCreds);

    return sock;
}

router.use(express.raw({ type: "*/*", limit: "5mb" }));

router.post("/", async (req, res, next) => {
    try {
        let payload = req.body;
        if (Buffer.isBuffer(payload)) {
            payload = JSON.parse(payload.toString("utf8").trim() || "{}");
        } else if (typeof payload === "string") {
            payload = JSON.parse(payload.trim() || "{}");
        }

        const { id, phoneNumber } = payload || {};
        if (!id || !phoneNumber) {
            return next(Boom.badRequest("Missing id or phoneNumber"));
        }

        const cleanNumber = String(phoneNumber).replace(/[^0-9]/g, "");
        if (!cleanNumber) {
            return next(Boom.badRequest("Invalid phoneNumber"));
        }

        await cleanupSession(id);

        const sock = await startSock(id);

        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error("Timed out waiting for connection update"));
            }, 20000);

            const onUpdate = (update) => {
                if (update.qr || update.connection === "connecting" || update.connection === "open") {
                    clearTimeout(timeout);
                    sock.ev.off("connection.update", onUpdate);
                    resolve();
                }
            };

            sock.ev.on("connection.update", onUpdate);
        });

        const code = await sock.requestPairingCode(cleanNumber);

        return res.status(200).json({
            message: "Pairing code requested successfully",
            id,
            code
        });
    } catch (err) {
        console.error("Error creating pairing code:", err);
        return next(Boom.boomify(err));
    }
});

router.get("/status/:id", async (req, res, next) => {
    const { id } = req.params;

    try {
        const qrFile = path.join(SESSIONS_PATH, `${id}.json`);

        if (await fs.pathExists(qrFile)) {
            const data = await fs.readJson(qrFile);
            return res.status(200).json(data);
        }

        if (activeSockets.has(id)) {
            const sock = activeSockets.get(id);
            const state = sock.user ? "connected" : "connecting";
            return res.status(200).json({ status: state });
        }

        return next(Boom.notFound("Session not found or not started"));
    } catch (err) {
        console.error("Error getting status:", err);
        return next(Boom.boomify(err));
    }
});

router.get("/creds", async (req, res, next) => {
    try {
        const dirs = await fs.readdir(AUTH_INFO_PATH);

        if (dirs.length === 0) {
            return next(Boom.notFound("No sessions found"));
        }

        const sessionFolder = dirs[0];
        const credsPath = path.join(AUTH_INFO_PATH, sessionFolder, "creds.json");

        if (!(await fs.pathExists(credsPath))) {
            return next(Boom.notFound("Credentials file not found"));
        }

        const creds = await fs.readJson(credsPath);
        return res.status(200).json(creds);
    } catch (err) {
        console.error("Error retrieving creds:", err);
        return next(Boom.boomify(err));
    }
});

router.get("/creds/download", async (req, res, next) => {
    try {
        const dirs = await fs.readdir(AUTH_INFO_PATH);

        if (dirs.length === 0) {
            return next(Boom.notFound("No sessions available to download"));
        }

        const sessionFolder = dirs[0];
        const credsPath = path.join(AUTH_INFO_PATH, sessionFolder, "creds.json");

        if (!(await fs.pathExists(credsPath))) {
            return next(Boom.notFound("Credentials file not found"));
        }

        return res.download(credsPath, `creds_${sessionFolder}.json`, (err) => {
            if (err) {
                console.error("Download error:", err);
                if (!res.headersSent) {
                    res.status(500).send("Error downloading file");
                }
            }
        });
    } catch (err) {
        console.error("Download error:", err);
        if (!res.headersSent) {
            res.status(500).send("Server error");
        }
    }
});

export default router;

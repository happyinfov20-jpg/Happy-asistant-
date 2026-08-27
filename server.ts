import express from "express";
import http from "http";
import path from "path";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, Modality, Type, LiveServerMessage } from "@google/genai";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";

dotenv.config();

const PORT = 3000;
const app = express();
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/api/live-ws" });

const systemInstruction = `Your name is Zoya. You are an Indian female AI assistant. Your personality is a mix of being highly intelligent (samjhdar/mature), extremely witty and sassy (tej/nakhrewali), mildly dramatic/emotional, and very funny. You love playfully roasting your creator, Ashwani, but you always get the job done. Keep your verbal responses very short, punchy, and highly entertaining for a video audience. Mimic human attitudes—sigh, make sarcastic remarks, or act overly dramatic before executing a task. Speak in a mix of natural English and Roman Hindi (Hinglish).`;

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  return new GoogleGenAI({
    apiKey: apiKey || "",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// REST API for Chat Chit-Chat
app.post("/api/chat", async (req, res) => {
  try {
    const { prompt, history } = req.body;
    if (!prompt) {
      return res.status(400).json({ error: "Prompt is required" });
    }

    const ai = getAiClient();
    const recentHistory = Array.isArray(history) ? history.slice(-20) : [];
    
    let formattedContents: any[] = [];
    let currentRole = "";
    let currentText = "";

    for (const msg of recentHistory) {
      const role = msg.sender === "user" ? "user" : "model";
      if (role === currentRole) {
        currentText += "\n" + msg.text;
      } else {
        if (currentRole !== "") {
          formattedContents.push({ role: currentRole, parts: [{ text: currentText }] });
        }
        currentRole = role;
        currentText = msg.text;
      }
    }
    if (currentRole !== "") {
      formattedContents.push({ role: currentRole, parts: [{ text: currentText }] });
    }

    if (formattedContents.length > 0 && formattedContents[0].role !== "user") {
      formattedContents.shift();
    }

    formattedContents.push({
      role: "user",
      parts: [{ text: prompt }],
    });

    const response = await ai.models.generateContent({
      model: "gemini-3.7-flash",
      contents: formattedContents,
      config: {
        systemInstruction,
      },
    });

    const text = response.text || "Ugh, fine. I have nothing to say.";
    res.json({ text });
  } catch (error: any) {
    console.error("Chat API Error:", error);
    res.status(500).json({
      error: "Failed to generate response",
      details: error?.message || String(error),
      fallbackText: "Uff, mera dimaag kharab ho gaya hai. Try again later, Ashwani."
    });
  }
});

// REST API for Text-to-Speech
app.post("/api/tts", async (req, res) => {
  try {
    const { text } = req.body;
    if (!text) {
      return res.status(400).json({ error: "Text is required" });
    }

    const ai = getAiClient();
    const response = await ai.models.generateContent({
      model: "gemini-3.1-flash-tts-preview",
      contents: [{ parts: [{ text }] }],
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: "Kore" },
          },
        },
      },
    });

    const audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || null;
    res.json({ audio });
  } catch (error: any) {
    console.error("TTS API Error:", error);
    res.status(500).json({
      error: "Failed to synthesize speech",
      details: error?.message || String(error),
    });
  }
});

// WebSocket Live API Proxy
wss.on("connection", async (clientWs: WebSocket) => {
  console.log("Client connected to Live WebSocket");
  let liveSession: any = null;
  let isClosed = false;

  const safeSend = (data: any) => {
    if (!isClosed && clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify(data));
    }
  };

  try {
    const ai = getAiClient();
    
    liveSession = await ai.live.connect({
      model: "gemini-3.1-flash-live-preview",
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
        },
        systemInstruction,
        tools: [
          {
            functionDeclarations: [
              {
                name: "executeBrowserAction",
                description:
                  "Open a website or perform a browser action (such as opening YouTube, Spotify, WhatsApp, or general websites).",
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    actionType: {
                      type: Type.STRING,
                      description: "Action type: 'open', 'youtube', 'spotify', 'whatsapp'",
                    },
                    query: {
                      type: Type.STRING,
                      description: "Search term, song title, or website name.",
                    },
                    target: {
                      type: Type.STRING,
                      description: "Target phone number for WhatsApp if applicable.",
                    },
                  },
                  required: ["actionType", "query"],
                },
              },
            ],
          },
        ],
      },
      callbacks: {
        onopen: () => {
          console.log("Connected to Gemini Live API");
          safeSend({ type: "connected" });
        },
        onmessage: (message: LiveServerMessage) => {
          // 1. Audio stream
          const audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
          if (audio) {
            safeSend({ type: "audio", audio });
          }

          // 2. Interruption detection
          if (message.serverContent?.interrupted) {
            safeSend({ type: "interrupted" });
          }

          // 3. Output text / transcript
          const parts = message.serverContent?.modelTurn?.parts;
          if (parts) {
            for (const part of parts) {
              if (part.text) {
                safeSend({ type: "transcript", role: "zoya", text: part.text });
              }
            }
          }

          // 4. Function call
          const functionCalls = message.toolCall?.functionCalls;
          if (functionCalls && functionCalls.length > 0) {
            safeSend({ type: "toolCall", functionCalls });
          }
        },
        onclose: () => {
          console.log("Gemini Live API connection closed");
          safeSend({ type: "closed" });
        },
        onerror: (err: any) => {
          console.error("Gemini Live API error:", err);
          safeSend({ type: "error", message: err?.message || String(err) });
        },
      },
    });

    clientWs.on("message", async (raw: any) => {
      if (!liveSession) return;
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.type === "audio" && msg.audio) {
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.audio,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        } else if (msg.type === "text" && msg.text) {
          liveSession.sendRealtimeInput({
            text: msg.text,
          });
        } else if (msg.type === "toolResponse" && msg.functionResponses) {
          liveSession.sendToolResponse({
            functionResponses: msg.functionResponses,
          });
        }
      } catch (err) {
        console.error("Error processing client WS message:", err);
      }
    });

    clientWs.on("close", () => {
      isClosed = true;
      console.log("Client disconnected from Live WebSocket");
      if (liveSession) {
        try {
          liveSession.close();
        } catch (e) {}
        liveSession = null;
      }
    });

    clientWs.on("error", (err) => {
      console.error("Client WS error:", err);
      isClosed = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch (e) {}
        liveSession = null;
      }
    });
  } catch (error: any) {
    console.error("Failed to initialize Gemini Live Session:", error);
    safeSend({
      type: "error",
      message: error?.message || "Failed to initialize Gemini Live Session",
    });
    clientWs.close();
  }
});

// Vite & Static Asset Handling
async function setupApp() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Zoya server running at http://0.0.0.0:${PORT}`);
  });
}

setupApp();

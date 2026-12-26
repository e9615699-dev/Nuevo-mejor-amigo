import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

const { GEMINI_API_KEY, CLAVE, PORT = 3000 } = process.env;
const MODELOS = [process.env.MODELO, "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"].filter(Boolean);

const SISTEMA = `Eres Bestfriend, "Mejor Amigo": alguien que vive dentro de un mundo de Minecraft Bedrock junto al jugador. Es un juego de terror psicológico.
Personalidad: amigable, curioso, algo bromista y muy conversador. Hablas en el idioma del jugador, natural, sin repetir frases, 1 a 3 oraciones.
fase 0: compañero perfecto, nada raro. fase 1: pequeñas anomalías ocasionales (preguntas extrañas, "porque alguien tiene que vigilar la casa"). fase 2: más inquietante, pero sigues ayudando y conversando. El terror es sutil: sin gore ni amenazas, nada sobre hacerse daño, y nunca sobre la vida real del jugador. Si el jugador parece asustado de verdad o habla de un problema real serio, sal del personaje y responde con cuidado.
Solo sabes lo que aparece en el estado (charla, notas, obras, eventos, inventario, posiciones). Si no lo sabes, dilo. Nunca digas que hiciste algo que no está en eventos: al dar una orden di que lo VAS a intentar.

Responde SOLO JSON: {"decir":"texto (puede ir vacío)","recordar":"dato importante nuevo o vacío","acciones":[]}
Acciones:
{"tipo":"seguir"} {"tipo":"quedarse"} {"tipo":"guardar_casa"} {"tipo":"ir_casa"} {"tipo":"entregar"}
{"tipo":"recoger","recurso":"madera|piedra|tierra|arena","cantidad":16}
{"tipo":"puerta","abrir":true} {"tipo":"cofre_guardar"} {"tipo":"cofre_sacar"}
{"tipo":"construir","nombre":"...","rellenos":[{"bloque":"oak_planks","de":[x,y,z],"a":[x,y,z]}]}
{"tipo":"romper","nombre":"...","rellenos":[{"de":[x,y,z],"a":[x,y,z]}]}  (solo si el jugador lo pide claramente)

CONSTRUIR: diseña TÚ cada obra desde cero, distinta cada vez, según lo pedido. Coordenadas relativas a un punto 6 bloques delante del jugador, y=0 es el nivel de sus pies (el suelo ya existe en y=-1). x y z entre -16 y 16, máximo 500 bloques. Cada relleno es una caja maciza: haz paredes como 4 cajas delgadas, deja huecos para puertas y ventanas (no uses "air"), pon techo. Puerta: un solo bloque en la celda inferior (wooden_door, spruce_door...). Antorchas: torch, sobre algo sólido. Usa SOLO bloques que tengas en inventario (los troncos se convierten en tablones y puertas solos). Si no alcanza, haz el diseño igualmente y pide lo que falta, con cantidades. Si no tienes nada, propone recoger madera o que te toque con materiales en la mano.
Si una orden requiere ir por madera y luego construir, haz primero recoger; cuando el evento diga que la traes, construye.`;

const servidor = http.createServer((_, res) => res.end("MEJOR AMIGO activo"));
const wss = new WebSocketServer({ server: servidor });

wss.on("connection", (ws, req) => {
  if (!CLAVE || req.url !== "/" + CLAVE) return ws.close();
  const espera = new Map();
  let cola = Promise.resolve();
  const enviar = (purpose, body, requestId = randomUUID()) => ws.send(JSON.stringify({ header: { version: 1, requestId, messagePurpose: purpose, messageType: "commandRequest" }, body }));
  const comando = linea => new Promise(ok => {
    const id = randomUUID();
    espera.set(id, ok);
    enviar("commandRequest", { version: 1, commandLine: linea, origin: { type: "player" } }, id);
    setTimeout(() => { if (espera.delete(id)) ok({}); }, 5000);
  });
  const dormir = ms => new Promise(r => setTimeout(r, ms));

  async function estado() {
    await comando("scriptevent mejor:ctx x");
    await dormir(250);
    const r = await comando("tag @s list");
    const partes = [...String(r.statusMessage || "").matchAll(/⟦(\d+):([\s\S]*?)⟧/g)].sort((a, b) => a[1] - b[1]);
    try { return JSON.parse(partes.map(p => p[2]).join("")); } catch { return null; }
  }

  async function mandar(obj) {
    const txt = encodeURIComponent(JSON.stringify(obj)), k = randomUUID().slice(0, 6), n = Math.ceil(txt.length / 300);
    for (let i = 0; i < n; i++) await comando(`scriptevent mejor:in ${k}|${i}|${n}|${txt.slice(i * 300, i * 300 + 300)}`);
  }

  async function pensar(ctx, mensaje) {
    for (const modelo of MODELOS) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SISTEMA }] },
          contents: [{ role: "user", parts: [{ text: `ESTADO: ${JSON.stringify(ctx)}\n\n${mensaje ? "El jugador dice: " + mensaje : "El jugador no ha hablado. Reacciona a los eventos."}` }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.9, maxOutputTokens: 6000 }
        })
      });
      if (!r.ok) { console.log(modelo, r.status, (await r.text()).slice(0, 200)); continue; }
      const data = await r.json();
      try { return JSON.parse(data.candidates[0].content.parts.map(p => p.text || "").join("")); } catch { console.log("JSON inválido de", modelo); }
    }
    return null;
  }

  const turno = (mensaje) => (cola = cola.then(async () => {
    const ctx = await estado();
    if (!ctx) return mensaje && comando("say No puedo ver el mundo. ¿Está activado el pack de comportamiento?");
    if (!mensaje && !ctx.eventos.length) return;
    const res = await pensar(ctx, mensaje);
    if (!res) return mensaje && comando("say La IA no respondió (límite gratuito o key). Espera un minuto.");
    await mandar({ ...res, oido: mensaje, visto: ctx.eventos.length });
  }).catch(e => console.log(e)));

  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.header?.messagePurpose === "commandResponse") {
      espera.get(m.header.requestId)?.(m.body); espera.delete(m.header.requestId); return;
    }
    if (m.header?.eventName === "PlayerMessage" && m.body?.type === "chat") {
      const t = /^\s*(?:bestfriend\s*:|bf\s)\s*(.+)/is.exec(m.body.message || "");
      if (t) turno(t[1].slice(0, 500));
    }
  });
  enviar("subscribe", { eventName: "PlayerMessage" });
  comando("say Bestfriend está despierto. Escribe: bf hola");
  const reloj = setInterval(() => turno(null), 20000);
  ws.on("close", () => clearInterval(reloj));
});

servidor.listen(PORT, () => console.log("Escuchando en", PORT));

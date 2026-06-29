require("dotenv").config();

const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(cors());
app.use(bodyParser.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "roblebot_token_123";
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const ADMIN_PHONE = process.env.ADMIN_PHONE;
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || "roble123";
const BUFFER_SECONDS = Number(process.env.BUFFER_SECONDS || 4);

const DATA_DIR = process.env.DATA_DIR || __dirname;

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DEFAULT_DATA_DIR = __dirname;
const LEADS_PATH = path.join(DATA_DIR, "leads.json");
const LOGS_PATH = path.join(DATA_DIR, "messages.json");
const LOCALIDADES_PATH = path.join(DEFAULT_DATA_DIR, "localidades.json");

if (!fs.existsSync(LEADS_PATH)) {
  fs.writeFileSync(LEADS_PATH, "{}", "utf8");
}
if (!fs.existsSync(LOGS_PATH)) {
  fs.writeFileSync(LOGS_PATH, "[]", "utf8");
}

const LOCALIDADES = JSON.parse(fs.readFileSync(LOCALIDADES_PATH, "utf8"));
const pendingBuffers = new Map();
const PLAN_SIZES = [20,30,35,40,49,60,65,80,100];
const MESSAGE_SPLIT = "\n\n<<<ROBLESPLIT>>>\n\n";

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJson(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8"); }
function normalize(text="") { return text.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu,"").replace(/[!¡?¿]/g,"").trim(); }
function cleanText(text="") { return text.replace(/[,.!?¿¡]/g," ").replace(/\s+/g," ").trim(); }
function titleCase(text="") { return text.trim().split(/\s+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" "); }
function addUnique(arr, val) { return [...new Set([...(arr || []), val].filter(v => v !== undefined && v !== null && v !== ""))]; }
function displayName(lead) { return lead.nombre_cliente || lead.whatsapp_profile_name || ""; }
function firstName(lead) { return (displayName(lead).split(/\s+/)[0] || ""); }
function addObs(lead, text) { if (text?.trim()) lead.observaciones = addUnique(lead.observaciones, text.trim()); }
function markAnswered(lead, topic) { lead.temas_respondidos = addUnique(lead.temas_respondidos, topic); }
function alreadyAnswered(lead, topic) { return (lead.temas_respondidos || []).includes(topic); }
function logMessage(direction, phone, text) {
  if (!text || !text.trim()) return;
  const logs = readJson(LOGS_PATH, []);
  logs.push({ direction, phone, text, created_at: new Date().toISOString() });
  writeJson(LOGS_PATH, logs.slice(-1500));
}


function splitLongChunk(chunk, maxLen = 480) {
  const clean = (chunk || "").trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const paragraphs = clean.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const parts = [];
  let current = "";

  for (const paragraph of paragraphs) {
    const candidate = (current ? current + "\n\n" : "") + paragraph;

    if (candidate.length <= maxLen) {
      current = candidate;
      continue;
    }

    if (current) {
      parts.push(current.trim());
      current = "";
    }

    if (paragraph.length <= maxLen) {
      current = paragraph;
      continue;
    }

    const lines = paragraph.split(/\n/).map(l => l.trim()).filter(Boolean);
    let lineBlock = "";

    for (const line of lines) {
      const lineCandidate = (lineBlock ? lineBlock + "\n" : "") + line;

      if (lineCandidate.length <= maxLen) {
        lineBlock = lineCandidate;
        continue;
      }

      if (lineBlock) {
        parts.push(lineBlock.trim());
        lineBlock = "";
      }

      if (line.length <= maxLen) {
        lineBlock = line;
      } else {
        const sentences = line.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [line];
        let sentenceBlock = "";

        for (const sentence of sentences.map(x => x.trim()).filter(Boolean)) {
          const sentenceCandidate = (sentenceBlock ? sentenceBlock + " " : "") + sentence;

          if (sentenceCandidate.length <= maxLen) {
            sentenceBlock = sentenceCandidate;
          } else {
            if (sentenceBlock) parts.push(sentenceBlock.trim());
            sentenceBlock = sentence;
          }
        }

        if (sentenceBlock) parts.push(sentenceBlock.trim());
      }
    }

    if (lineBlock) current = lineBlock;
  }

  if (current) parts.push(current.trim());
  return parts;
}

function prepareOutgoing(text) {
  if (!text || !text.trim()) return "";

  const manualChunks = text
    .split(MESSAGE_SPLIT)
    .map(x => x.trim())
    .filter(Boolean);

  const finalChunks = [];

  for (const chunk of manualChunks) {
    finalChunks.push(...splitLongChunk(chunk));
  }

  return finalChunks.join(MESSAGE_SPLIT);
}

function isWaitingAcknowledgment(text) {
  const msg = normalize(text);

  const hasQuestion =
    msg.includes("cuanto") ||
    msg.includes("precio") ||
    msg.includes("valor") ||
    msg.includes("flete") ||
    msg.includes("incluye") ||
    msg.includes("saber") ||
    msg.includes("consulta") ||
    msg.includes("pregunta") ||
    msg.includes("duda") ||
    msg.includes("terreno") ||
    msg.includes("plano") ||
    msg.includes("foto") ||
    msg.includes("terminacion") ||
    msg.includes("financi") ||
    msg.includes("cuota") ||
    msg.includes("grosor") ||
    msg.includes("espesor");

  if (hasQuestion) return false;

  return (
    msg === "gracias" ||
    msg === "muchas gracias" ||
    msg === "dale gracias" ||
    msg === "dale muchas gracias" ||
    msg === "perfecto gracias" ||
    msg === "ok gracias" ||
    msg === "genial gracias" ||
    msg === "dale" ||
    msg === "ok" ||
    msg === "perfecto" ||
    msg.includes("espero cotizacion") ||
    msg.includes("espero la cotizacion") ||
    msg.includes("espero presupuesto") ||
    msg.includes("aguardo") ||
    msg.includes("quedo atento") ||
    msg.includes("quedo atenta") ||
    msg.includes("gracias espero") ||
    msg.includes("gracias aguardo")
  );
}

function maybeAliasLocality(text) {
  const msg = normalize(text).replace(/\s+/g, "");
  const aliases = {
    "cipoleti": "Cipolletti",
    "cipoletti": "Cipolletti",
    "cipolletti": "Cipolletti",
    "chosmalal": "Chos Malal",
    "nqn": "Neuquén Capital",
    "neuquencapital": "Neuquén Capital",
    "neuquen": "Neuquén Capital",
    "villapehuenia": "Villa Pehuenia",
    "pehuenia": "Pehuenia"
  };

  for (const [key, value] of Object.entries(aliases)) {
    if (msg.includes(key.replace(/\s+/g, ""))) return value;
  }

  return null;
}

function isYesOnly(text) {
  const msg = normalize(text);
  return msg === "si" || msg === "sí" || msg === "sii" || msg === "si si" || msg === "sí sí";
}

function questionTypeFromText(text = "") {
  const msg = normalize(text);
  if (msg.includes("nombre")) return "nombre";
  if (msg.includes("promo") && (msg.includes("otra") || msg.includes("diferente") || msg.includes("medida"))) return "interes";
  if (msg.includes("metros") || msg.includes("dormitorios")) return "necesidad";
  if (msg.includes("terreno")) return "terreno";
  if (msg.includes("terminacion") || msg.includes("cementicia") || msg.includes("machimbre") || msg.includes("revestir")) return "terminacion";
  if (msg.includes("contado") || msg.includes("financiacion") || msg.includes("ambas")) return "pago";
  if (msg.includes("plano") || msg.includes("distribucion") || msg.includes("grande") || msg.includes("chica")) return "plano_feedback";
  return "general";
}

function extractName(text) {
  const raw = text.trim();
  const patterns = [
    /(?:me llamo|mi nombre es)\s+([a-zA-ZáéíóúÁÉÍÓÚñÑ\s]{2,35})/,
    /^soy\s+([a-zA-ZáéíóúÁÉÍÓÚñÑ\s]{2,35})$/
  ];
  for (const p of patterns) {
    const m = raw.match(p);
    if (m?.[1]) {
      const name = cleanText(m[1]);
      const bad = ["de","del","para","la","el","una","un","neuquen","bariloche","pehuenia","plottier"];
      if (name && !bad.includes(normalize(name))) return titleCase(name);
    }
  }
  return null;
}
function extractMeters(text) {
  const nums = [];
  let m;
  const regex = /\b(\d{2,3})\b/g;
  while ((m = regex.exec(normalize(text))) !== null) {
    const n = Number(m[1]);
    if (n >= 15 && n <= 100) nums.push(n);
  }
  return [...new Set(nums)];
}
function extractBedrooms(text) {
  const msg = normalize(text);
  let m = msg.match(/(\d)\s*(dormitorio|dormitorios|habitacion|habitaciones|pieza|piezas|ambiente|ambientes)/);
  if (m) return Number(m[1]);
  if (msg.includes("monoambiente")) return 0;
  if (msg.includes("un dormitorio") || msg.includes("una habitacion")) return 1;
  if (msg.includes("dos dormitorios") || msg.includes("dos habitaciones")) return 2;
  if (msg.includes("tres dormitorios") || msg.includes("tres habitaciones")) return 3;
  return null;
}
function extractPeople(text) {
  const msg = normalize(text);
  const m = msg.match(/(?:somos|para)\s+(\d)\s+(?:personas|persona)/);
  if (m) return Number(m[1]);

  if (
    msg.includes("para mi y mi hijo") ||
    msg.includes("para mi y mi hija") ||
    msg.includes("para mi hijo y yo") ||
    msg.includes("para mi hija y yo") ||
    msg.includes("mi hijo y yo") ||
    msg.includes("mi hija y yo")
  ) return 2;

  if (msg.includes("para mi pareja y yo")) return 2;
  if (msg.includes("para mi mama") || msg.includes("para mi papa") || msg.includes("para mi madre") || msg.includes("para mi padre")) return 1;
  if (msg.includes("para mis padres")) return 2;
  return null;
}
function extractLocality(text) {
  const alias = maybeAliasLocality(text);
  if (alias) return alias;

  const raw = cleanText(text);
  const msg = normalize(raw);
  const sorted = [...LOCALIDADES].sort((a,b) => b.nombre.length - a.nombre.length);

  for (const loc of sorted) {
    const n = normalize(loc.nombre).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|\\s)${n}(\\s|$)`, "i");
    if (re.test(msg)) return loc.nombre;
  }

  return null;
}
function detectPayment(text) {
  const msg = normalize(text);
  const fin = msg.includes("financi") || msg.includes("cuota") || msg.includes("anticipo");
  const cash = msg.includes("contado") || msg.includes("un pago") || msg.includes("efectivo");
  if (fin && cash) return "ambas";
  if (fin) return "financiado";
  if (cash) return "contado";
  if (msg.includes("ambas")) return "ambas";
  return null;
}
function detectTerrain(text) {
  const msg = normalize(text);
  if (msg.includes("no tengo terreno") || msg.includes("sin terreno") || msg.includes("estoy buscando terreno") || msg.includes("todavia no tengo") || msg.includes("aun no tengo")) return "no";
  if (msg.includes("si tengo un terreno") || msg.includes("si tengo terreno") || msg.includes("tengo un terreno") || msg.includes("tengo terreno") || msg.includes("tenemos un terreno") || msg.includes("tenemos terreno") || msg.includes("terreno vacio") || msg.includes("queremos construir ahi") || msg.includes("ya tengo terreno") || msg.includes("cuento con terreno")) return "sí";
  return null;
}
function detectFinish(text) {
  const msg = normalize(text);

  if (
    msg.includes("no se") ||
    msg.includes("no tengo idea") ||
    msg.includes("todavia no lo decidi") ||
    msg.includes("a definir")
  ) return "a definir";

  const finishes = [];
  if (msg.includes("cementicia") || msg.includes("placa")) finishes.push("placa cementicia");
  if (msg.includes("machimbre") || msg.includes("bombe") || msg.includes("bombé")) finishes.push("machimbre bombé");
  if (msg.includes("para revestir") || msg.includes("revestir despues")) finishes.push("para revestir");

  const unique = [...new Set(finishes)];
  if (unique.length > 1) return unique.join(" y ");
  if (unique.length === 1) return unique[0];

  return null;
}
function detectNeedType(text) {
  const msg = normalize(text);
  if (msg.includes("monoambiente")) return "monoambiente";
  if (msg.includes("chico") || msg.includes("chica") || msg.includes("pequena")) return "vivienda chica";
  if (msg.includes("grande") || msg.includes("amplia") || msg.includes("familiar")) return "vivienda familiar";
  if (msg.includes("para mi hijo") || msg.includes("para mi hija")) return "para hijo/a";
  if (msg.includes("para mi mama") || msg.includes("para mi papa") || msg.includes("para mis padres")) return "para familiar";
  return null;
}
function coverageAsked(text) {
  const msg = normalize(text);
  return ["llegan","trabajan en","entregan en","hacen en","cubren","envian a","van a"].some(x => msg.includes(x));
}
function planFeedback(text) {
  const msg = normalize(text);

  if (
    ["esta bien","me sirve","me gusta","esa seria","esa me gusta","si me sirve","esta mejor","está mejor","si esta mejor","sí está mejor","si, esta mejor"].some(x => msg.includes(normalize(x))) ||
    (msg.includes("mejor") && !msg.includes("mas grande") && !msg.includes("más grande") && !msg.includes("mas chica") && !msg.includes("más chica"))
  ) return "ok";

  if (["mas grande","muy chica","muy chico","me queda chica","necesito mas espacio","mas amplio","un poco mas"].some(x => msg.includes(x))) return "bigger";
  if (["mas chica","mas chico","muy grande","demasiado grande","me sobra","menos metros"].some(x => msg.includes(x))) return "smaller";
  return null;
}
function isFiller(text) {
  const msg = normalize(text);
  return ["bueno","dale","ok","okay","joya","genial","perfecto","claro","listo","por favor","porfa","gracias","muchas gracias"].includes(msg);
}

const INCLUDED = ["estructura","paredes","techo","aberturas","terminaciones","terminacion exterior","caños electricos","cajas electricas"];
const NOT_INCLUDED = ["platea","pintura","cableado","tomas","teclas","artefactos","agua","gas","desagues","amoblamiento","muebles","sanitarios","griferias","ceramicos"];
function includedQuery(text) {
  const msg = normalize(text);
  if (!(msg.includes("incluye") || msg.includes("viene con") || msg.includes("trae"))) return null;
  const all = [...INCLUDED, ...NOT_INCLUDED];
  for (const item of all) if (msg.includes(normalize(item))) return item;
  return "general";
}
function answerIncluded(item) {
  if (item === "general") return includesBlock();

  const norm = normalize(item);
  const isIn = INCLUDED.some(x => normalize(x) === norm);

  if (isIn) {
    return `Sí, *${item}* está incluido.

La vivienda se entrega con estructura, paredes, techo, aberturas y terminaciones correspondientes al modelo elegido.

En electricidad dejamos caños y cajas colocadas.`;
  }

  if (norm === "platea") {
    return `Así que no, la *platea* no está incluida.

Quedan a cargo del cliente: platea, pintura, cableado eléctrico final, tomas, teclas, artefactos, conexiones de agua/gas/desagües, amoblamiento, sanitarios, griferías y cerámicos si no se agregan como opcionales.`;
  }

  return `No, *${item}* no está incluido.

Quedan a cargo del cliente: platea, pintura, cableado eléctrico final, tomas, teclas, artefactos, conexiones de agua/gas/desagües, amoblamiento, sanitarios, griferías y cerámicos si no se agregan como opcionales.`;
}

function analyze(text) {
  const msg = normalize(text);
  const finishDetected = detectFinish(text);

  const greeting = msg.includes("hola") || msg.includes("buenas") || msg.includes("buen dia") || msg.includes("buenas tardes") || msg.includes("buenas noches");
  const asksInfo = msg.includes("info") || msg.includes("informacion") || msg.includes("averiguar") || msg.includes("quiero saber");
  const asksPromo = msg.includes("promo") || msg.includes("promocion") || msg.includes("oferta") || msg.includes("publicacion");
  const asksPromoAvailability = asksPromo && (msg.includes("disponible") || msg.includes("vigente") || msg.includes("sigue") || msg.includes("activa") || msg.includes("esta disponible") || msg.includes("está disponible"));
  const asksPromoDeadline = asksPromo && (msg.includes("hasta cuando") || msg.includes("hasta cuándo") || msg.includes("vence") || msg.includes("vigencia"));
  const asksOtherPromo = msg.includes("otra promo") || msg.includes("otras promos") || msg.includes("otra promocion") || msg.includes("otras promociones");
  const asksPromoInfo = asksPromo && !asksOtherPromo;

  const asksIncrease = msg.includes("aumentan") || msg.includes("aumento") || msg.includes("actualizan") || msg.includes("actualizacion") || msg.includes("indice");
  const asksAdminFees =
    msg.includes("gastos administrativos") ||
    msg.includes("gasto administrativo") ||
    msg.includes("gastas administrativos") ||
    msg.includes("administrativos") ||
    msg.includes("descuento de gastos") ||
    msg.includes("descuenta de gastos");
  const asksFreight = msg.includes("flete") || msg.includes("envio") || msg.includes("envío") || msg.includes("traslado") || msg.includes("llevarla") || msg.includes("llevarla hasta");
  const asksThickness = msg.includes("grosor") || msg.includes("espesor") || msg.includes("milimetro") || msg.includes("milímetro") || msg.includes("mm");

  const asksPrice = !asksIncrease && !asksAdminFees && !asksFreight && (msg.includes("precio") || msg.includes("valor") || msg.includes("cuanto") || msg.includes("sale"));
  const asksPlan = msg.includes("plano") || msg.includes("distribucion") || msg.includes("modelo");
  const asksPhotos =
    msg.includes("foto") ||
    msg.includes("imagen") ||
    msg.includes("imagenes") ||
    msg.includes("imágenes") ||
    msg.includes("terminada") ||
    msg.includes("casas hechas") ||
    msg.includes("a ver") ||
    msg.includes("ver estilos") ||
    msg.includes("ver los estilos") ||
    msg.includes("mandame fotos") ||
    msg.includes("mostrame") ||
    msg.includes("mostrarme");

  const asksFinancing = msg.includes("financi") || msg.includes("cuota") || msg.includes("anticipo") || msg.includes("garante");
  const asksDelivery = msg.includes("entrega") || msg.includes("demora") || msg.includes("tarda") || msg.includes("montaje");
  const asksPlate = msg.includes("platea") || msg.includes("base") || msg.includes("cimiento") || msg.includes("losa");

  // Ojo: nombrar "placa cementicia" o "machimbre" puede ser una elección, no una pregunta.
  const asksFinish =
    !finishDetected &&
    (msg.includes("terminacion") || msg.includes("terminación") || msg.includes("revestimiento") || msg.includes("estilos") || msg.includes("materiales"));

  const asksRequirements = msg.includes("requisitos") || msg.includes("documentos") || msg.includes("documentacion") || msg.includes("papeles") || msg.includes("que necesito") || msg.includes("medios de pago") || msg.includes("formas de pago");

  const asksOffice =
    msg.includes("oficina") ||
    msg.includes("pasar por") ||
    msg.includes("ir a ver") ||
    msg.includes("ir a conocer") ||
    msg.includes("visitar") ||
    msg.includes("casa de muestra") ||
    msg.includes("fabrica") ||
    msg.includes("aguado") ||
    msg.includes("horario") ||
    msg.includes("atienden") ||
    msg.includes("atencion") ||
    msg.includes("atención");

  const asksCompany =
    !asksOffice && (
      msg.includes("hace cuantos anos") ||
      msg.includes("hace cuanto") ||
      msg.includes("cuantos anos") ||
      msg.includes("cuántos años") ||
      msg.includes("trayectoria") ||
      msg.includes("empresa") ||
      msg.includes("quienes son") ||
      msg.includes("construyen") ||
      msg.includes("contruyen") ||
      msg.includes("construccion") ||
      msg.includes("construcción") ||
      msg.includes("cuantas casas") ||
      msg.includes("cuántas casas")
    );

  const facts = {
    greeting, asksInfo, asksPromo, asksPromoInfo, asksPromoAvailability, asksPromoDeadline, asksOtherPromo,
    asksIncrease, asksAdminFees, asksFreight, asksThickness, asksPrice, asksPlan, asksPhotos,
    asksFinancing, asksDelivery, asksPlate, asksFinish, asksRequirements, asksCompany, asksOffice,
    asksCoverage: coverageAsked(text),
    includedItem: includedQuery(text),
    meters: extractMeters(text),
    bedrooms: extractBedrooms(text),
    people: extractPeople(text),
    name: extractName(text),
    locality: extractLocality(text),
    payment: detectPayment(text),
    terrain: detectTerrain(text),
    finish: finishDetected,
    needType: detectNeedType(text),
    planFeedback: planFeedback(text),
    filler: isFiller(text),
    yesOnly: isYesOnly(text),
    waitingAck: isWaitingAcknowledgment(text),
    raw: text
  };

  facts.recognized =
    facts.greeting || facts.asksInfo || facts.asksPromo || facts.asksPromoAvailability ||
    facts.asksPromoDeadline || facts.asksOtherPromo || facts.asksIncrease || facts.asksAdminFees ||
    facts.asksFreight || facts.asksThickness || facts.asksPrice || facts.asksPlan || facts.asksPhotos ||
    facts.asksFinancing || facts.asksDelivery || facts.asksPlate || facts.asksFinish || facts.asksRequirements ||
    facts.asksCompany || facts.asksOffice || facts.asksCoverage || facts.includedItem || facts.meters.length ||
    facts.bedrooms !== null || facts.people !== null || facts.name || facts.locality || facts.payment ||
    facts.terrain || facts.finish || facts.needType || facts.planFeedback || facts.filler || facts.yesOnly || facts.waitingAck;

  return facts;
}

function updateLead(lead, facts, profileName) {
  if (profileName && !lead.whatsapp_profile_name) lead.whatsapp_profile_name = profileName;
  if (facts.name) lead.nombre_cliente = facts.name;
  if (facts.locality) lead.localidad = facts.locality;
  if (facts.payment) lead.forma_pago = facts.payment;
  if (facts.terrain) lead.tiene_terreno = facts.terrain;

  if (facts.finish) {
    lead.terminacion_exterior = facts.finish;
    if (facts.finish.includes(" y ")) {
      lead.terminaciones_exteriores = facts.finish.split(" y ").map(x => x.trim());
    } else if (facts.finish !== "a definir") {
      lead.terminaciones_exteriores = [facts.finish];
    }
  }

  if (facts.needType) lead.tipo_necesidad = facts.needType;
  if (facts.bedrooms !== null) lead.dormitorios = facts.bedrooms;
  if (facts.people !== null) lead.personas = facts.people;
  if (facts.meters.length) lead.metros_interes = [...new Set([...(lead.metros_interes || []), ...facts.meters])];

  if (facts.asksPromo) lead.interes_principal = "promo_30";

  if (facts.meters.some(m => m !== 30) || facts.bedrooms !== null || facts.needType || facts.people !== null) {
    if (!lead.interes_principal || lead.interes_principal === "indefinido") lead.interes_principal = "otra_medida";
    if (facts.asksPromo && facts.meters.some(m => m !== 30)) lead.interes_principal = "mixto";
  }

  if (facts.people === 2 && !facts.meters.length && facts.bedrooms === null && !lead.metros_interes?.length) {
    lead.awaiting_need_confirmation = true;
    lead.suggested_meters = 45;
    lead.suggested_bedrooms = 2;
  }

  lead.ultimo_mensaje = facts.raw;
  lead.updated_at = new Date().toISOString();
}

function welcomeBlock(lead) {
  const name = firstName(lead);

  return `Hola ${name || ""} 😊 Soy Erica, de Viviendas Roble.

¡Muchas gracias por escribirnos!`.replace("Hola  😊","¡Hola! 😊")
  + MESSAGE_SPLIT +
  `Somos una empresa familiar con más de *40 años de trayectoria*.

Te acompañamos durante el proceso hasta que puedas tener tu vivienda.`
  + MESSAGE_SPLIT +
  `Actualmente tenemos una *promo disponible de 30 m²* y también realizamos viviendas de otras medidas y diseños.`
  + MESSAGE_SPLIT +
  `Si en algún momento querés conocernos personalmente, te invitamos a visitar nuestra fábrica y casa de muestra en *Aguado 2345, Neuquén Capital*.

Atendemos de *lunes a viernes de 10:00 a 18:00 hs*.`;
}
function promoBlock(availability=false) {
  const intro = availability
    ? "Sí, la promo de 30 m² sigue disponible 😊"
    : "Te paso la información principal de la promo de 30 m² 😊";

  return `${intro}

*Precio en 1 pago:*
$15.990.000

*Financiado:*
Anticipo de $8.250.500
Hasta *48 cuotas desde $335.000*`
  + MESSAGE_SPLIT +
  `A tener en cuenta:
• La platea no está incluida.
• El flete se confirma según la localidad.
• Las cuotas se actualizan cada 3 meses según el índice de la construcción.
• Para financiación se solicitan 2 garantes con DNI y recibo de sueldo.
• Los valores tienen validez por 7 días.
• Sanitarios, griferías y cerámicos son opcionales.
• En pago contado, los gastos administrativos están bonificados.`;
}
function financingBlock() {
  return `Sobre la financiación: trabajamos con anticipo y cuotas. También se puede entregar un anticipo mayor y financiar menos.

Para financiación se solicitan 2 garantes, DNI y recibos de sueldo.

Las cuotas se actualizan cada 3 meses según el índice de la construcción.`;
}
function increaseBlock() {
  return `Sobre los aumentos, las cuotas se actualizan cada 3 meses según el índice de la construcción.

Te puedo pasar una referencia de los últimos valores/actualizaciones para que tengas una idea, pero es solo orientativo: no podemos predecir exactamente cuánto va a aumentar en los próximos meses.`;
}

function adminFeesBlock() {
  return `Los gastos administrativos son del *3%*.

En pago contado, esos gastos administrativos están bonificados.`;
}

function promoDeadlineBlock() {
  return `Las promociones suelen modificarse el último día de cada mes.

Si estás interesado, lo ideal es revisar la cotización vigente para confirmar valores y condiciones actualizadas.`;
}

function otherPromoBlock() {
  return `Por el momento, la promo disponible es la de *30 m²*.

También trabajamos otras medidas y diseños, pero se cotizan según el modelo, la terminación exterior y la localidad.`;
}

function officeBlock() {
  return `Podés pasar por nuestra fábrica y casa de muestra en *Aguado 2345, Neuquén Capital*.

Atendemos de *lunes a viernes de 10:00 a 18:00 hs*.

Te esperamos para que puedas conocer las viviendas y ver detalles personalmente 😊`;
}

function freightBlock(lead) {
  if (lead.localidad) {
    return `Para ${lead.localidad}, dejame confirmarte bien el valor del flete junto con la cotización para no pasarte un número incorrecto.`;
  }

  return `El flete se calcula según la localidad.

Decime dónde se colocaría la vivienda y lo confirmo junto con la cotización.`;
}

function thicknessBlock(lead) {
  return `Sobre el grosor: en placa cementicia trabajamos con *8 mm* y para zona de cordillera recomendamos *10 mm*.

Si querés comparar *machimbre bombé* y *placa cementicia*, lo dejo registrado para cotizar ambas opciones.`;
}
function requirementsBlock() {
  return `Para cotizar bien necesitamos: medida aproximada o dormitorios, localidad, si ya contás con terreno, terminación exterior y forma de pago.

Se puede consultar pago contado o financiación. Para financiación se solicitan 2 garantes, DNI y recibos de sueldo.`;
}
function companyBlock() {
  return `Somos una empresa familiar con más de *40 años de trayectoria*.

La empresa se fundó en Buenos Aires en 1983. En 1987 abrió sus oficinas en Neuquén Capital. En 2004 trasladó la fábrica desde Buenos Aires a Plottier y desde 2007 la fábrica quedó radicada definitivamente en Neuquén.

Hoy trabajamos para Neuquén, Río Negro, La Pampa y Chubut, con más de *20.000 viviendas entregadas* en el país.

También podés conocer nuestra fábrica y casa de muestra en *Aguado 2345, Neuquén Capital*. Atendemos de *lunes a viernes de 10:00 a 18:00 hs*.`;
}
function includesBlock() {
  return `Te cuento cómo entregamos la vivienda 😊

La vivienda se entrega con estructura, paredes, techo, aberturas y terminaciones correspondientes al modelo elegido.

En electricidad dejamos caños y cajas colocadas. Luego se pasan cables, tomas, teclas y artefactos.

Quedan a cargo del cliente: platea, cableado eléctrico final, conexiones de agua/gas/desagües, pintura, amoblamiento y provisiones opcionales.`;
}
function deliveryBlock() {
  return `Una vez terminada la platea y enviada la foto, el plazo estimado de entrega es de 60 a 90 días.

El montaje de una vivienda de 30 m² suele realizarse en aproximadamente 2 a 3 días, según condiciones del lugar y clima.`;
}
function plateBlock() {
  return `La platea queda a cargo del cliente.

Al firmar el contrato, entregamos el plano de platea correspondiente a la vivienda elegida.

Si querés, también te puedo contar qué incluye la vivienda y qué queda a cargo del cliente.`;
}
function finishBlock() {
  return `Tenemos tres opciones de terminación exterior:

• Placa cementicia
• Machimbre bombé
• Opción para revestir

Cada terminación tiene un estilo distinto y también cambia el precio.

Si querés, te puedo mostrar referencias de las tres para que decidas con más claridad.

Para zonas de Patagonia más húmedas solemos recomendar placa cementicia de 10 mm.`;
}
function photosBlock() {
  return `Te muestro las tres opciones principales de terminación exterior para que puedas compararlas:

• *Placa cementicia*
• *Machimbre bombé*
• *Opción para revestir*

Cada terminación tiene un estilo distinto y también cambia el precio.

Con esta referencia, ¿ya tenés alguna decidida o querés que cotice más de una opción?`;
}
function plansBlock() {
  return `Te paso el link con los planos orientativos:

https://viviendasroble.com/planos/`
  + MESSAGE_SPLIT +
  `Ahí podés ver varias distribuciones.

Podés descargarlas, reenviarlas o mandarnos una captura de pantalla del plano que te interese.`
  + MESSAGE_SPLIT +
  `Los planos se pueden modificar, siempre respetando la cantidad de metros cuadrados cotizados.

Si ya tenés tu propio plano, también nos lo podés enviar para cotizarlo.`;
}
function coverageBlock(lead) {
  if (!lead.localidad) return `Sí 😊 Trabajamos en distintas localidades de Neuquén, Río Negro, La Pampa y Chubut.

Decime qué localidad tenés en mente y te confirmo mejor.`;

  return `Sí 😊 Trabajamos en ${lead.localidad}.

Dejame confirmarte bien las condiciones de entrega para esa zona.`;
}

function nearestPlanSize(meters) {
  if (!meters) return null;
  return PLAN_SIZES.reduce((best, curr) => Math.abs(curr - meters) < Math.abs(best - meters) ? curr : best, PLAN_SIZES[0]);
}
function planFromLead(lead) {
  if (lead.metros_interes?.length) return nearestPlanSize(lead.metros_interes[lead.metros_interes.length - 1]);
  if (lead.dormitorios !== undefined) {
    if (lead.dormitorios === 0) return 30;
    if (lead.dormitorios === 1) return 35;
    if (lead.dormitorios === 2) return 49;
    if (lead.dormitorios >= 3) return 65;
  }
  if (lead.tipo_necesidad === "vivienda chica") return 35;
  if (lead.tipo_necesidad === "vivienda familiar") return 60;
  return null;
}
function nextPlan(current, dir) {
  const idx = PLAN_SIZES.indexOf(current);
  if (idx < 0) return dir === "bigger" ? 49 : 30;
  return dir === "bigger" ? PLAN_SIZES[Math.min(idx + 1, PLAN_SIZES.length - 1)] : PLAN_SIZES[Math.max(idx - 1, 0)];
}
function planBlock(lead, size, reason="initial") {
  lead.plano_actual = size;
  lead.planos_mostrados = addUnique(lead.planos_mostrados, size);
  lead.awaiting_plan_feedback = true;
  lead.last_question_type = "plano_feedback";

  const intro = reason === "bigger" ? "Mirá, te muestro una opción un poco más amplia 😊" :
                reason === "smaller" ? "Claro, te muestro una opción más compacta 😊" :
                "Te paso una referencia de plano para que puedas ver una distribución posible 😊";

  return `${intro}

*Plano orientativo de ${size} m²:*
https://viviendasroble.com/planos/`
  + MESSAGE_SPLIT +
  `En ese link podés ver todos los planos orientativos.

Podés descargarlos, reenviarlos o mandarnos una captura del que te guste.

También se pueden modificar, siempre respetando la cantidad de metros cuadrados cotizados. Si ya tenés tu propio plano, también podés enviarlo para cotizarlo.`
  + MESSAGE_SPLIT +
  `¿Sentís que esta medida/distribución se acerca a lo que buscás o la ves más grande o más chica de lo que necesitás?`;
}

function peopleSuggestionBlock(lead) {
  lead.last_question_type = "need_confirmation";
  return `Para dos personas, aproximadamente te puedo ofrecer algo de *45 m² con 2 habitaciones* como referencia.

También puede ser una opción más chica o más grande, y con más o menos habitaciones según lo que estés buscando.

¿Te parece que una idea así se acerca a lo que necesitás?`;
}

function nextQuestion(lead) {
  if (!displayName(lead)) return "Antes de seguir, ¿me decís tu nombre así dejo registrada la consulta?";
  if (!lead.interes_principal) return "¿Te interesaría saber más sobre la promo o necesitás algo diferente?";
  if (lead.awaiting_need_confirmation) return null;
  if ((lead.interes_principal === "otra_medida" || lead.interes_principal === "mixto") && !lead.metros_interes?.length && lead.dormitorios === undefined && !lead.tipo_necesidad) {
    return "Para orientarte mejor, ¿cuántos metros cuadrados aproximadamente tenés en mente y cuántos dormitorios te gustaría que tenga?";
  }
  if (lead.awaiting_plan_feedback) return null;
  if ((lead.interes_principal === "otra_medida" || lead.interes_principal === "mixto") && !lead.plano_validado) return null;
  if (!lead.localidad) return "¿En qué localidad se colocaría la vivienda?";
  if (!lead.tiene_terreno) return "¿Ya contás con terreno o todavía estás buscando?";
  if (!lead.terminacion_exterior) return "¿Qué terminación exterior te interesa: placa cementicia, machimbre bombé u opción para revestir? Si todavía no lo decidís, te puedo enviar imágenes de referencia.";
  if (!lead.forma_pago) return "¿Querés consultar pago contado, financiación o ambas opciones?";
  return null;
}
function status(lead) {
  if (lead.requiere_humano) return "requiere_humano";
  if (!displayName(lead)) return "falta_nombre";
  if (!lead.interes_principal) return "falta_interes";
  if (lead.awaiting_need_confirmation) return "validando_necesidad";
  if ((lead.interes_principal === "otra_medida" || lead.interes_principal === "mixto") && !lead.metros_interes?.length && lead.dormitorios === undefined && !lead.tipo_necesidad) return "falta_necesidad";
  if (lead.awaiting_plan_feedback) return "validando_plano";
  if ((lead.interes_principal === "otra_medida" || lead.interes_principal === "mixto") && !lead.plano_validado) return "validando_plano";
  if (!lead.localidad) return "falta_localidad";
  if (!lead.tiene_terreno) return "falta_terreno";
  if (!lead.terminacion_exterior) return "falta_terminacion";
  if (!lead.forma_pago) return "falta_pago";
  return "listo_para_humano";
}

function applyContextualShortReply(lead, facts, previous) {
  if (facts.planFeedback && previous.last_question_type === "plano_feedback") {
    facts.recognized = true;
    return;
  }

  if (!facts.yesOnly) return;

  const last = previous.last_question_type;

  if (last === "terreno") {
    facts.terrain = "sí";
    lead.tiene_terreno = "sí";
    facts.recognized = true;
    return;
  }

  if (last === "pago") {
    facts.payment = "ambas";
    lead.forma_pago = "ambas";
    facts.asksFinancing = true;
    facts.recognized = true;
    return;
  }

  if (last === "terminacion") {
    facts.asksPhotos = true;
    facts.recognized = true;
    return;
  }

  if (last === "interes") {
    facts.asksPromo = true;
    facts.asksPromoInfo = true;
    lead.interes_principal = "promo_30";
    facts.recognized = true;
    return;
  }

  if (last === "need_confirmation") {
    lead.awaiting_need_confirmation = false;
    lead.metros_interes = addUnique(lead.metros_interes, lead.suggested_meters || 45);
    lead.dormitorios = lead.suggested_bedrooms || 2;
    lead.interes_principal = "otra_medida";
    facts.confirmedSuggestedNeed = true;
    facts.recognized = true;
    return;
  }
}

function buildResponse(lead, facts, previous) {
  const parts = [];
  const addOnce = (topic, text) => {
    if (!text || alreadyAnswered(lead, topic)) return;
    parts.push(text);
    markAnswered(lead, topic);
  };

  if (previous.requiere_humano) {
    return "";
  }

  if (previous.status === "listo_para_humano" || previous.ready_message_sent) {
    if (facts.waitingAck) {
      if (!lead.final_thanks_sent) {
        lead.final_thanks_sent = true;
        return "Gracias por la paciencia 😊";
      }
      return "";
    }

    if (!facts.recognized) {
      lead.requiere_humano = true;
      addObs(lead, facts.raw);
      return "";
    }

    addObs(lead, facts.raw);

    if (facts.asksOffice) return officeBlock();
    if (facts.asksCompany) return companyBlock();
    if (facts.asksOtherPromo) return otherPromoBlock();
    if (facts.asksPromoDeadline) return promoDeadlineBlock();
    if (facts.includedItem) return answerIncluded(facts.includedItem);
    if (facts.asksIncrease) return increaseBlock();
    if (facts.asksAdminFees) return adminFeesBlock();
    if (facts.asksFreight) return freightBlock(lead);
    if (facts.asksThickness) return thicknessBlock(lead);
    if (facts.asksFinancing || facts.asksRequirements) return facts.asksRequirements ? requirementsBlock() : financingBlock();
    if (facts.asksDelivery) return deliveryBlock();
    if (facts.asksPlate && !facts.includedItem) return plateBlock();
    if (facts.asksFinish) return finishBlock();
    if (facts.asksPlan) return plansBlock();
    if (facts.asksPhotos) return photosBlock();
    if (facts.asksCoverage && !facts.asksFreight) return coverageBlock(lead);
    if (facts.asksPrice) return "Lo tengo en cuenta 😊 Ya tengo la información principal para revisar la cotización. Te pido que me aguardes unos minutos y ya vuelvo con el presupuesto.";
    return "";
  }

  if (!facts.recognized) {
    lead.requiere_humano = true;
    addObs(lead, facts.raw);
    return "";
  }

  if (facts.greeting) parts.push(welcomeBlock(lead));
  if (facts.asksPromo || (facts.asksInfo && !facts.meters.length && !facts.bedrooms)) {
    if (facts.asksOtherPromo) {
      addOnce("otra_promo", otherPromoBlock());
    } else if (facts.asksPromoDeadline) {
      addOnce("vigencia_promo", promoDeadlineBlock());
    } else if (!lead.promo_sent) {
      addOnce("promo", promoBlock(facts.asksPromoAvailability));
      lead.promo_sent = true;
      if (!lead.interes_principal) lead.interes_principal = "promo_30";
    }
  }
  if (facts.asksOffice) addOnce("oficina", officeBlock());
  if (facts.asksCompany) addOnce("empresa", companyBlock());
  if (facts.asksIncrease) addOnce("aumentos", increaseBlock());
  if (facts.asksAdminFees) addOnce("gastos_admin", adminFeesBlock());
  if (facts.asksFreight) addOnce("flete", freightBlock(lead));
  if (facts.asksThickness) addOnce("grosor", thicknessBlock(lead));
  if (facts.asksFinancing) addOnce("financiacion", financingBlock());
  if (facts.asksRequirements) addOnce("requisitos", requirementsBlock());
  if (facts.asksDelivery) addOnce("entrega", deliveryBlock());
  if (facts.asksPlate && !facts.includedItem) addOnce("platea", plateBlock());
  if (facts.asksFinish) addOnce("terminacion_info", finishBlock());
  if (facts.asksPlan) addOnce("planos", plansBlock());
  if (facts.asksPhotos) addOnce("fotos", photosBlock());
  if (facts.includedItem) parts.push(answerIncluded(facts.includedItem));
  if (facts.asksCoverage && !facts.asksFreight) parts.push(coverageBlock(lead));

  if (facts.terrain === "no" && previous.tiene_terreno !== "no") {
    parts.push("No hay problema 😊 Ojalá llegue pronto ese terreno. Nos encantaría acompañarte en el proceso de construir tu casa cuando llegue el momento.");
  }

  if (facts.planFeedback && lead.awaiting_plan_feedback) {
    if (facts.planFeedback === "ok") {
      lead.plano_validado = true;
      lead.awaiting_plan_feedback = false;
      lead.awaiting_need_confirmation = false;
      parts.push("Buenísimo 😊 Entonces tomamos esa medida/distribución como referencia.");
    } else {
      const current = lead.plano_actual || planFromLead(lead) || 35;
      const n = nextPlan(current, facts.planFeedback);
      parts.push(planBlock(lead, n, facts.planFeedback));
      return parts.join("\n\n");
    }
  }

  if (lead.awaiting_need_confirmation && facts.people === 2 && !facts.meters.length && facts.bedrooms === null) {
    parts.push(peopleSuggestionBlock(lead));
    return parts.join("\n\n");
  }

  if (facts.confirmedSuggestedNeed) {
    parts.push("Perfecto 😊 Entonces tomamos como referencia una vivienda de aproximadamente 45 m² con 2 habitaciones.");
  }

  const gotNewNeed = (facts.meters.length || facts.bedrooms !== null || facts.needType || facts.confirmedSuggestedNeed) && !lead.awaiting_plan_feedback && !lead.plano_validado && (lead.interes_principal === "otra_medida" || lead.interes_principal === "mixto");
  if (gotNewNeed) {
    const size = planFromLead(lead);
    if (size) {
      parts.push(planBlock(lead, size, "initial"));
      return parts.join("\n\n");
    }
  }

  if (facts.finish === "a definir" && previous.terminacion_exterior !== "a definir") {
    parts.push(`No hay problema 😊 Lo dejo como *a definir* por ahora.

¿Te gustaría que te envíe imágenes de referencia para ver la diferencia entre placa cementicia, machimbre bombé y opción para revestir?

Para zonas de Patagonia más húmedas solemos recomendar placa cementicia de 10 mm.`);
  }

  const q = nextQuestion(lead);
  const answeredFaq = facts.asksPlate || facts.asksDelivery || facts.asksFinancing || facts.asksRequirements || facts.asksFinish || facts.asksPlan || facts.asksPhotos || facts.includedItem || facts.asksIncrease || facts.asksAdminFees || facts.asksFreight || facts.asksThickness || facts.asksCompany || facts.asksOffice;

  if (q) {
    if (facts.asksPhotos) {
      lead.last_question_type = "terminacion";
      // photosBlock ya pregunta si decidió alguna terminación; no agregamos otra pregunta.
    } else {
      if (facts.greeting && parts.length) {
        parts.push(MESSAGE_SPLIT + q);
      } else {
        parts.push(q);
      }
      lead.last_question_type = questionTypeFromText(q);
    }
  } else {
    lead.ready_message_sent = true;
    parts.push(`${firstName(lead) ? firstName(lead) + ", " : ""}ya tengo la información principal para preparar la cotización.

Te pido que me aguardes unos minutos y ya vuelvo con el presupuesto.

Si mientras tanto querés aclararme algo más, dejamelo escrito y lo tengo en cuenta.`);
  }

  return parts.filter(Boolean).join("\n\n");
}

async function sendWhatsApp(to, text) {
  if (!text || !text.trim()) return;

  const messages = text.split(MESSAGE_SPLIT).map(m => m.trim()).filter(Boolean);

  for (const msg of messages) {
    if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID || WHATSAPP_TOKEN.includes("PEGAR")) {
      console.log("SIMULATED SEND TO", to, "\n", msg);
    } else {
      await axios.post(`https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`,
        { messaging_product: "whatsapp", to, type: "text", text: { body: msg } },
        { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" } }
      );
    }

    if (messages.length > 1) {
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  }
}
async function notifyAdmin(lead, from) {
  if (!ADMIN_PHONE || lead.admin_notified || lead.status !== "listo_para_humano") return;
  const summary = `Nuevo lead filtrado - Viviendas Roble

Nombre: ${displayName(lead) || "-"}
Teléfono: ${from}
Interés: ${lead.interes_principal || "-"}
Metros: ${(lead.metros_interes || []).join(", ") || "-"}
Dormitorios: ${lead.dormitorios ?? "-"}
Personas: ${lead.personas ?? "-"}
Localidad: ${lead.localidad || "-"}
Terreno: ${lead.tiene_terreno || "-"}
Terminación exterior: ${lead.terminacion_exterior || "-"}
Pago: ${lead.forma_pago || "-"}
Plano actual: ${lead.plano_actual || "-"}
Observaciones: ${(lead.observaciones || []).join(" | ") || "-"}
Último mensaje: ${lead.ultimo_mensaje || "-"}`;
  await sendWhatsApp(ADMIN_PHONE, summary);
  lead.admin_notified = true;
}
async function processCombined(phone, text, profileName=null) {
  const leads = readJson(LEADS_PATH, {});
  const lead = leads[phone] || {
    phone,
    created_at: new Date().toISOString(),
    metros_interes: [],
    temas_consultados: [],
    observaciones: [],
    planos_mostrados: [],
    temas_respondidos: [],
    respondido: false,
    admin_notified: false,
    ready_message_sent: false,
    promo_sent: false,
    interes_principal: null,
    status: "nuevo"
  };

  const previous = JSON.parse(JSON.stringify(lead));
  const facts = analyze(text);
  updateLead(lead, facts, profileName);
  applyContextualShortReply(lead, facts, previous);
  const rawReply = buildResponse(lead, facts, previous);
  const reply = prepareOutgoing(rawReply);
  lead.status = status(lead);

  leads[phone] = lead;
  writeJson(LEADS_PATH, leads);
  logMessage("in", phone, text);
  if (reply && reply.trim()) logMessage("out", phone, reply);
  await sendWhatsApp(phone, reply);

  if (lead.status === "listo_para_humano") {
    await notifyAdmin(lead, phone);
    leads[phone] = lead;
    writeJson(LEADS_PATH, leads);
  }
  return { lead, reply };
}
function queueMessage(phone, text, profileName) {
  let b = pendingBuffers.get(phone);
  if (!b) b = { messages: [], profileName, timer: null, resolvers: [] };
  b.messages.push(text);
  if (profileName) b.profileName = profileName;
  if (b.timer) clearTimeout(b.timer);
  const promise = new Promise(resolve => b.resolvers.push(resolve));
  b.timer = setTimeout(async () => {
    const current = pendingBuffers.get(phone);
    if (!current) return;
    pendingBuffers.delete(phone);
    const combined = current.messages.join("\n");
    const result = await processCombined(phone, combined, current.profileName);
    current.resolvers.forEach(r => r(result));
  }, BUFFER_SECONDS * 1000);
  pendingBuffers.set(phone, b);
  return promise;
}

app.get("/", (req,res) => res.redirect("/panel"));
app.get("/panel", (req,res) => res.sendFile(path.join(__dirname, "panel.html")));
app.get("/simular", (req,res) => res.sendFile(path.join(__dirname, "simular.html")));

app.get("/api/leads", (req,res) => {
  if (req.query.password !== PANEL_PASSWORD) return res.status(401).json({error:"No autorizado"});
  const leads = readJson(LEADS_PATH, {});
  const list = Object.values(leads).sort((a,b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
  res.json(list);
});
app.get("/api/messages", (req,res) => {
  if (req.query.password !== PANEL_PASSWORD) return res.status(401).json({error:"No autorizado"});
  res.json(readJson(LOGS_PATH, []));
});
app.post("/api/leads/:phone/respondido", (req,res) => {
  if (req.query.password !== PANEL_PASSWORD) return res.status(401).json({error:"No autorizado"});
  const leads = readJson(LEADS_PATH, {});
  const lead = leads[req.params.phone];
  if (!lead) return res.status(404).json({error:"Lead no encontrado"});
  lead.respondido = true;
  lead.status = "respondido";
  lead.updated_at = new Date().toISOString();
  leads[req.params.phone] = lead;
  writeJson(LEADS_PATH, leads);
  res.json({ok:true, lead});
});
app.post("/api/simular", async (req,res) => {
  const phone = req.body.phone || "5492990000000";
  const text = req.body.text || "";
  const profileName = req.body.profileName || null;
  if (!text.trim()) return res.status(400).json({error:"Mensaje vacío"});
  const result = await queueMessage(phone, text, profileName);
  res.json(result);
});
app.get("/webhook", (req,res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});
app.post("/webhook", async (req,res) => {
  try {
    const value = req.body.entry?.[0]?.changes?.[0]?.value;
    const message = value?.messages?.[0];
    if (!message || message.type !== "text") return res.sendStatus(200);
    const from = message.from;
    const text = message.text.body;
    const profileName = value?.contacts?.[0]?.profile?.name || null;
    queueMessage(from, text, profileName).catch(err => console.error(err));
    res.sendStatus(200);
  } catch (err) {
    console.error("Webhook error:", err.response?.data || err.message);
    res.sendStatus(200);
  }
});
app.listen(PORT, () => console.log(`RobleBot v3 activo en puerto ${PORT} | Buffer ${BUFFER_SECONDS}s`));

import { prisma } from "@/lib/prisma";

export const SLAB_KEY = "pooja_pandit_slabs";
export const OFFLINE_KEY = "pooja_offline_content";

export const DEFAULT_SLABS = [
  { base: 1000, pandit: 50, extra: 20 },
  { base: 2000, pandit: 45, extra: 20 },
  { base: 4000, pandit: 40, extra: 25 },
  { base: 8000, pandit: 35, extra: 25 },
  { base: 16000, pandit: 30, extra: 30 },
  { base: 32000, pandit: 25, extra: 30 },
  { base: 64000, pandit: 20, extra: 35 },
  { base: 128000, pandit: 20, extra: 40 },
].map((s) => ({ ...s, company: 100 - s.pandit - s.extra }));

export const DEFAULT_OFFLINE_CONTENT = {
  how_title: "How It Works",
  how_intro:
    "With Rantraa, welcome an experienced Pandit Ji to your home for a traditional pooja, performed with complete rituals.",
  how_steps: [
    { title: "Choose Your Date & Time", description: "Pick the date and time slot that suits your family." },
    { title: "Confirm Your Booking", description: "Complete the payment and receive your booking confirmation." },
    { title: "Welcome Your Pandit Ji", description: "Your Pandit Ji arrives at your home at the scheduled time." },
    { title: "Participate in the Pooja", description: "Take part in the pooja with your family, guided by Pandit Ji." },
  ],
  prep_title: "What to Prepare",
  prep_note: "",
  prep_required: [
    "A clean, suitable space for the pooja",
    "Comfortable seating for family members",
    "A family member to welcome Pandit Ji",
  ],
  prep_optional: ["Fresh flowers or fruits"],
  prep_footer: "Rantraa provides the complete pooja samagri.",
};

/* ---------- storage (SystemState key/value) ---------- */
async function readState(key) {
  try {
    const row = await prisma.systemState.findUnique({ where: { key } });
    return row?.value ?? null;
  } catch (e) {
    console.error(`readState(${key}) failed, using defaults:`, e?.message);
    return null;
  }
}

export function writeState(key, value) {
  const now = new Date();
  return prisma.systemState.upsert({
    where: { key },
    update: { value, updatedAt: now },
    create: { id: key, key, value, updatedAt: now },
  });
}

/* ---------- cleaners ---------- */
export function cleanSlabs(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map((s) => ({ base: Number(s?.base), pandit: Number(s?.pandit), extra: Number(s?.extra) }))
    .filter((s) => s.base > 0 && s.pandit >= 0 && s.extra >= 0)
    .map((s) => ({ ...s, company: Math.round((100 - s.pandit - s.extra) * 100) / 100 }))
    .sort((a, b) => a.base - b.base);
}

const str = (v, d = "") => (typeof v === "string" ? v : d);
const list = (v, d = []) =>
  Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : d;

export function cleanOffline(v) {
  const x = v && typeof v === "object" ? v : {};
  const d = DEFAULT_OFFLINE_CONTENT;
  return {
    how_title: str(x.how_title, d.how_title),
    how_intro: str(x.how_intro, d.how_intro),
    how_steps: Array.isArray(x.how_steps)
      ? x.how_steps
          .map((s) => ({ title: str(s?.title).trim(), description: str(s?.description).trim() }))
          .filter((s) => s.title || s.description)
      : d.how_steps,
    prep_title: str(x.prep_title, d.prep_title),
    prep_note: str(x.prep_note, d.prep_note),
    prep_required: list(x.prep_required, d.prep_required),
    prep_optional: list(x.prep_optional, d.prep_optional),
    prep_footer: str(x.prep_footer, d.prep_footer),
  };
}

export async function getSlabs() {
  const cleaned = cleanSlabs(await readState(SLAB_KEY));
  return cleaned.length ? cleaned : DEFAULT_SLABS;
}

export async function getOfflineContent() {
  return cleanOffline(await readState(OFFLINE_KEY));
}

/* ---------- pricing (same logic is mirrored in the app: src/utils/poojaPrice.js) ---------- */
export function getModePrice(pooja, mode) {
  const n = Number(mode === "offline" ? pooja?.offline_price : pooja?.online_price);
  return n > 0 ? n : 0;
}

export function availableModes(pooja) {
  return ["online", "offline"].filter((m) => getModePrice(pooja, m) > 0);
}

export function resolveMode(pooja, mode) {
  const modes = availableModes(pooja);
  if (mode && modes.includes(mode)) return mode;
  if (modes.includes(pooja?.default_mode)) return pooja.default_mode;
  return modes[0] || "online";
}

export function pickSlab(slabs, base) {
  let chosen = slabs[0];
  for (const s of slabs) if (s.base <= base) chosen = s;
  return chosen;
}

// All money maths is done in paise (integers). total is in rupees with up to
// 2 decimals; totalPaise is the exact integer to send to Razorpay.
export function calcQuote(pooja, mode, pandits, slabs) {
  const m = resolveMode(pooja, mode);
  const basePaise = Math.round(getModePrice(pooja, m) * 100);
  if (!(basePaise > 0)) throw new Error("Price is not set for this pooja");
  const base = basePaise / 100;

  if (m === "online") {
    return {
      mode: m,
      base,
      pandits: 1,
      extraPandits: 0,
      perPandit: 0,
      total: base,
      totalPaise: basePaise,
      slab: null,
    };
  }

  const maxRaw = Math.floor(Number(pooja.max_pandits));
  const max = maxRaw > 1 ? maxRaw : 1;
  const count = Math.min(Math.max(parseInt(pandits, 10) || 1, 1), max);
  const slab = pickSlab(slabs, base);
  const extraPandits = count - 1;
  const perPanditPaise = Math.round((basePaise * (slab.pandit + slab.extra)) / 100);
  const totalPaise = basePaise + extraPandits * perPanditPaise;

  return {
    mode: m,
    base,
    pandits: count,
    extraPandits,
    perPandit: perPanditPaise / 100,
    total: totalPaise / 100,
    totalPaise,
    slab,
  };
}

export async function quotePooja({ poojaId, mode, pandits }) {
  const pooja = await prisma.poojas.findUnique({ where: { id: Number(poojaId) } });
  if (!pooja) throw new Error("Pooja not found");
  const slabs = await getSlabs();
  return { pooja, ...calcQuote(pooja, mode, pandits, slabs) };
}
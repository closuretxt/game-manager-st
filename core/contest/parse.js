// Tolerant parsers for the contest LLM outputs. Pure (no SillyTavern
// imports) so the tests load them as plain source. Malformed tags are skipped,
// never thrown.

import { parseEffects, stripEffects } from "./effects.js";

function contestAttrs(raw) {
    const out = {};
    const re = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/g;
    let m;
    while ((m = re.exec(String(raw ?? ""))) !== null) {
        out[m[1].toLowerCase()] = String(m[2] ?? m[3] ?? m[4] ?? "")
            .replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    }
    return out;
}

// A group's <roll> (dice modules that take mod/DC inputs, 3.5): numbers
// clamped to sane d20-scale bounds, dc null when missing or unreadable.
export function contestRoll(a, text) {
    const num = v => Number(String(v ?? "").replace(/\s+/g, ""));
    const mod = Math.max(-30, Math.min(30, Math.trunc(num(a.mod)) || 0));
    const dcRaw = num(a.dc);
    const dc = String(a.dc ?? "").trim() !== "" && Number.isFinite(dcRaw) ? Math.max(1, Math.min(40, Math.trunc(dcRaw))) : null;
    const advRaw = String(a.adv ?? a.advantage ?? "").trim();
    const adv = /^(true|yes|adv|advantage|1)$/i.test(advRaw) ? 1 : /^(dis|disadvantage|-1)$/i.test(advRaw) ? -1 : 0;
    const impossible = /^(true|yes|1)$/i.test(String(a.impossible ?? "").trim()) || /impossible/i.test(String(a.dc ?? ""));
    // Inputs of the other dice modules: dice pools (pool vs opp), a
    // percentile target, step dice sizes (die vs). null = not given.
    const bounded = (v, lo, hi) => {
        const n = num(String(v ?? "").replace(/%$/, ""));
        return String(v ?? "").trim() !== "" && Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.trunc(n))) : null;
    };
    const dieSize = v => {
        const m = /^\s*d?(\d+)\s*$/i.exec(String(v ?? ""));
        return m ? Math.max(4, Math.min(20, Number(m[1]))) : null;
    };
    return {
        actor: String(a.actor || "").trim(),
        mod,
        dc,
        adv,
        impossible,
        pool: bounded(a.pool, 0, 20),
        opp: bounded(a.opp ?? a.opposed, 0, 20),
        target: bounded(a.target ?? a.chance, 1, 99),
        die: dieSize(a.die),
        vs: dieSize(a.vs),
        reason: String(text ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200),
    };
}

// Oracle reply (possibly partial, while streaming) -> groups. An unterminated
// <clash> is included with the tiers closed so far, so the bubble renders
// groups live; incomplete tiers are skipped.
export function parseOracleGroups(text) {
    const groups = [];
    if (!text) return groups;
    const re = /<clash\b([^>]*?)>([\s\S]*?)(?:<\/clash>|$)/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
        const attrs = contestAttrs(m[1]);
        const body = m[2] || "";
        const sides = [];
        const sideRe = /<side\b([^>]*?)(?:\/>|>)/gi;
        let s;
        while ((s = sideRe.exec(body)) !== null) {
            const a = contestAttrs(s[1]);
            if (!String(a.actor || "").trim()) continue;
            sides.push({
                who: String(a.who || "party").toLowerCase() === "enemy" ? "enemy" : "party",
                actor: String(a.actor).trim(),
                speed: Math.max(0, Math.trunc(Number(a.speed) || 0)),
                action: String(a.action || "").trim().slice(0, 140),
            });
        }
        const tiers = [];
        const tierRe = /<tier\b([^>]*?)>([\s\S]*?)<\/tier>/gi;
        let t;
        while ((t = tierRe.exec(body)) !== null) {
            const a = contestAttrs(t[1]);
            tiers.push({
                name: String(a.name || "").trim(),
                chance: Math.max(0, Number(a.chance) || 0),
                outcome: stripEffects(t[2]).replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
                effects: parseEffects(t[2]),
            });
        }
        const rollM = /<roll\b([^>]*?)(?:\/>|>([\s\S]*?)<\/roll>)/i.exec(body);
        const roll = rollM ? contestRoll(contestAttrs(rollM[1]), rollM[2]) : null;
        groups.push({ title: String(attrs.title || "Clash").slice(0, 100), sides, tiers, roll });
    }
    return groups;
}

// Final groups: at least one side and two named tiers each.
export function sanitizeOracleGroups(groups) {
    return (Array.isArray(groups) ? groups : [])
        .map(g => ({
            title: String(g?.title || "Clash").slice(0, 100),
            sides: (g?.sides || []).filter(sd => sd?.actor),
            tiers: (g?.tiers || []).filter(t => t?.name && t.outcome),
            roll: g?.roll || null,
        }))
        .filter(g => g.sides.length && g.tiers.length >= 2);
}

// Pre-pass contest tags (races, scored contests, challenges):
//   <contest kind="race" rivals="Red Comet, Ironhoof"/>  -> start / continue
//   <contest round="false"/>                           -> no round this message
//   <contest_end/>                                     -> the scene left it
// Returns { contest: { kind, rivals, round } | null, end }.
export function parseContestTag(text) {
    const src = String(text ?? "");
    const end = /<contest_end\b/i.test(src);
    const m = /<contest\b([^>]*?)(?:\/>|>[\s\S]*?<\/contest>)/i.exec(src);
    if (!m) return { contest: null, end };
    const a = contestAttrs(m[1]);
    const kind = String(a.kind || "").trim().toLowerCase();
    const rivals = String(a.rivals || a.rival || "").split(/[,;]+/).map(n => n.trim()).filter(Boolean).slice(0, 8);
    const round = !/^(false|no|0)$/i.test(String(a.round ?? "").trim());
    return { contest: { kind, rivals, round }, end };
}

// Pre-pass ally acts:<act actor="Mara" speed="3" title="Cover Kael">intent</act>.
export function parseActs(text) {
    const out = [];
    const re = /<act\b([^>]*?)(?:\/>|>([\s\S]*?)<\/act>)/gi;
    let m;
    while ((m = re.exec(String(text ?? ""))) !== null) {
        const a = contestAttrs(m[1]);
        const actor = String(a.actor || a.char || "").trim();
        if (!actor) continue;
        const body = String(m[2] || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
        const title = String(a.title || a.action || "").trim();
        out.push({
            actor,
            speed: Math.max(0, Math.trunc(Number(a.speed) || 0)),
            title: title.slice(0, 80),
            text: (body || title).slice(0, 200),
            target: String(a.target || "").trim().slice(0, 80),
            after: String(a.after || "").trim().slice(0, 80),
        });
    }
    return out;
}

// WI character ordering — while a character is in the PARTY, their World Info
// entry is lifted above the rest and always fires. Lorebooks full of character
// entries keyed by name otherwise bury party members: any NPC named in the
// scene triggers and, at the same order, can push the party's entries down an
// outlet or out of the token budget.
//
// - Hook: ST emits WORLDINFO_ENTRIES_LOADED with the loaded entries BEFORE it
//   sorts and scans them. Those are shallow copies of the cached book
//   ({ uid, world, ...rest }), so editing them lasts one generation and never
//   reaches the saved lorebook — leaving the party restores the entry for free.
// - Books: global + character books only. Chat and persona books are skipped
//   (the user's call: those are deliberate per-chat/persona picks).
// - Matching: an entry belongs to a party member when its title (memo) names
//   them, else one of its plain (non-regex) keys does: the full name or an
//   alias (case/punctuation-insensitive); a title may also be a first/last
//   name alone — unambiguous hits only.
// - Effect: order + WI_ORDER_BOOST (so party entries keep their own relative
//   order), constant = always fires, probability off. Disabled entries stay
//   disabled. Dead characters don't count as present.
// - Opt-in per chat (feature_wi_ordering), off everywhere by default.

import { getContext } from "../../../../extensions.js";
import { gmSettings } from "../core/features.js";
import { stateManager } from "../core/stateManager.js";
import { logDebug } from "../core/debug.js";

const WI_ORDER_BOOST = 100;

function wiNorm(v) {
    return String(v ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

// Party sheet a WI entry is about, or null. Title first, then keys.
function wiSheetForEntry(entry, party) {
    const cands = [entry?.comment, ...(Array.isArray(entry?.key) ? entry.key : [])];
    for (const [i, cand] of cands.entries()) {
        const raw = String(cand ?? "").trim();
        // Regex keys (/.../flags) aren't names.
        if (!raw || /^\/.+\/[a-z]*$/i.test(raw)) continue;
        const n = wiNorm(raw);
        if (!n) continue;
        const exact = party.filter(c => wiNamesOf(c).some(x => wiNorm(x) === n));
        if (exact.length === 1) return exact[0];
        if (exact.length > 1) continue;
        // First or last name alone ("Lyra" for "Lyra Moonwhisper"): the TITLE
        // only, single words of 3+ letters. Keys are often loose words, and a
        // location key like "forest" must not claim "Forest Guardian".
        if (i > 0 || n.includes(" ") || n.length < 3) continue;
        const part = party.filter(c => wiNamesOf(c).some(x => {
            const w = wiNorm(x).split(" ");
            return w.length > 1 && (w[0] === n || w[w.length - 1] === n);
        }));
        if (part.length === 1) return part[0];
    }
    return null;
}

function wiNamesOf(c) {
    return [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])];
}

// Lifts and forces the party's entries in place. Returns the boosted entries'
// labels (for the debug log).
function boostPartyEntries(lists, party, boost) {
    const out = [];
    if (!party.length) return out;
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
            if (!entry || entry.disable) continue;
            const sheet = wiSheetForEntry(entry, party);
            if (!sheet) continue;
            entry.order = (Number(entry.order) || 0) + boost;
            entry.constant = true;
            entry.useProbability = false;
            out.push(`${entry.comment || entry.uid} -> ${sheet.name}`);
        }
    }
    return out;
}

function onEntriesLoaded(payload) {
    try {
        const s = gmSettings();
        if (!s.enabled || !s.feature_wi_ordering || !payload) return;
        const party = (stateManager.getData().characters || []).filter(c => c?.name && c.state?.mode !== "dead");
        const hits = boostPartyEntries([payload.globalLore, payload.characterLore], party, WI_ORDER_BOOST);
        if (hits.length) logDebug(`wiOrdering: boosted ${hits.length} entr${hits.length === 1 ? "y" : "ies"}: ${hits.join(", ")}`);
    } catch (e) {
        console.error("[Game Manager] WI ordering failed:", e);
    }
}

export function initWiOrdering() {
    const st = getContext();
    const ev = st.event_types?.WORLDINFO_ENTRIES_LOADED;
    if (!ev) {
        logDebug("wiOrdering: this SillyTavern has no WORLDINFO_ENTRIES_LOADED event — feature inactive.");
        return;
    }
    st.eventSource.on(ev, onEntriesLoaded);
}

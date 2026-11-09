// Notifications — optional popups (via the status bubble above the input bar)
// for game-state events: stat and resource changes, items gained/lost, skills
// used or earned, EXP grants, level-ups, deaths, knockouts and status effects.
//
// Instead of threading notification calls through every subsystem, this module
// WRAPS the mutating stateManager/progression methods at init time: each wrap
// runs the original mutation first, then reads the fresh state to compose the
// message. Mutations stay notification-agnostic; uninstalling the feature is
// just not calling init().
//
// Gated per category in the settings drawer (Interface → Notifications).
// UI-originated edits (sheet +/- buttons, EXP nudges, revive) pass
// silent: true — popups for the user's own clicks would be pure noise.
// Game-driven changes notify regardless of edit mode.

import { extension_settings } from "../../../../extensions.js";
import { extensionName } from "../core/constants.js";
import { logDebug } from "../core/debug.js";
import { stateManager } from "../core/stateManager.js";
import { progression } from "../core/progression.js";
import { onDiceRoll } from "../core/valueResolver.js";
import { statusBubble } from "./statusBubble.js";
import { logNotification } from "./messageLog.js";
import { bondDefs, stageDef } from "../core/bonds.js";
import { weekday, formatDuration, planWhenText } from "../core/chrono.js";

// Every popup also lands in the open message log (ui/messageLog.js) — a
// no-op outside a post-pass or with "Attach to message" off.
function emit(html, duration, isHtml) {
    statusBubble.notify(html, duration, isHtml);
    logNotification(html);
}

function settings() {
    return extension_settings[extensionName];
}

// Master gate: extension on, notifications on, and the event's category
// enabled. Edit mode does NOT suppress notifications — only UI-originated
// mutations do (they pass silent: true); game-driven changes (AI tool tags,
// combat, transactions) always notify so the player sees outcomes live.
function allowed(category) {
    const s = settings();
    return !!(s.enabled && s.notify_enabled && s[category]);
}

// Party characters notify by default; enemies only with notify_enemies.
function actorAllowed(charId) {
    if (stateManager.getCharacter(charId)) return true;
    return !!settings().notify_enemies;
}

function signed(n) {
    const v = Math.trunc(Number(n) || 0);
    return v >= 0 ? `+${v}` : `${v}`;
}

// Escapes a dynamic value before it goes into a notification line (the
// bubble renders highlighted lines as HTML).
function esc(v) {
    return String(v ?? "")
        .replace(/&/g, "\u0026amp;")
        .replace(/</g, "\u0026lt;")
        .replace(/>/g, "\u0026gt;")
        .replace(/"/g, "\u0026quot;");
}

// Inline highlight spans (styled in style.css under .gm_status_line).
const hl = {
    name: v => `<span class="gm_n_name">${esc(v)}</span>`,   // actor names
    pos: v => `<span class="gm_n_pos">${esc(v)}</span>`,     // gains, heals, level-ups
    neg: v => `<span class="gm_n_neg">${esc(v)}</span>`,     // losses, damage
    val: v => `<span class="gm_n_val">${esc(v)}</span>`,     // tracked names / values
    dim: v => `<span class="gm_n_dim">${esc(v)}</span>`,     // secondary info
};

// Wraps a method: runs the original, then fires `after(args, result, prev)`
// guarded so a notification bug can never break the mutation itself.
// `before(args)` (optional) captures state the mutation is about to
// overwrite — free-text fields need the old value to show "old → new".
function wrapMethod(obj, method, after, before) {
    const original = obj[method];
    obj[method] = function (...args) {
        let prev;
        try {
            if (before) prev = before(args);
        } catch (e) {
            console.error("[Game Manager] notification failed:", e);
        }
        const result = original.apply(obj, args);
        try {
            after(args, result, prev);
        } catch (e) {
            console.error("[Game Manager] notification failed:", e);
        }
        return result;
    };
}

// Long free-text values are cut for the popup line; the sheet has the rest.
function clip(v, max = 80) {
    const s = String(v ?? "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Snapshot of a list's entries and their current values, keyed by object, so
// the after-hook can tell which entry the mutation added or rewrote without
// re-implementing stateManager's name matching.
function snapshotValues(list) {
    return new Map((Array.isArray(list) ? list : []).map(e => [e, e?.value]));
}

// Finds the entry a free-text setter touched: a new entry, or one whose value
// differs from the snapshot. Returns null when nothing actually changed (the
// LLM restated the same text) — no popup for a no-op.
function changedEntry(list, prev) {
    for (const e of Array.isArray(list) ? list : []) {
        if (!prev.has(e)) return { entry: e, old: null };
        if (String(prev.get(e) ?? "") !== String(e?.value ?? "")) return { entry: e, old: prev.get(e) };
    }
    return null;
}

function textChangeLine(owner, res) {
    const { entry, old } = res;
    const from = old != null && String(old).trim() ? `${hl.dim(clip(old))} → ` : "";
    return `${owner ? `${hl.name(owner)} · ` : ""}${hl.val(entry.name)}: ${from}${hl.val(clip(entry.value))}`;
}

export const notifications = {
    init() {
        // ---------- stats & resources (applyDelta) ----------
        wrapMethod(stateManager, "applyDelta", ([charId, type, name, opts = {}], ok) => {
            if (opts?.silent) return; // manual sheet edit — user's own click
            if (!ok || (type !== "resource" && type !== "attribute")) return;
            if (!allowed("notify_stats") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            if (!char) return;
            const entry = char[type === "resource" ? "resources" : "attributes"]
                ?.find(e => String(e.name).toLowerCase() === String(name).toLowerCase());
            const hasDelta = opts.delta !== undefined && opts.delta !== null && opts.delta !== "";
            const d = Math.trunc(Number(opts.delta) || 0);
            const change = hasDelta ? (d >= 0 ? hl.pos(signed(opts.delta)) : hl.neg(signed(opts.delta))) : `→ ${hl.val(opts.value)}`;
            const now = entry ? hl.dim(` (now ${entry.value})`) : "";
            emit(`${hl.name(char.name)} · ${hl.val(name)}: ${change}${now}`, 14000, true);
        });

        // ---------- free-text details (traits: Clothing, Mood...) ----------
        // Only the tracker calls updateTrait (manual edits go through the
        // sheet editor), so every call here is a game-driven change worth
        // surfacing — an LLM quietly rewriting someone's outfit should show.
        wrapMethod(stateManager, "updateTrait", ([charId], ok, prev) => {
            if (!ok || !prev || !allowed("notify_stats") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            const res = char && changedEntry(char.traits, prev);
            if (res) emit(textChangeLine(char.name, res), 16000, true);
        }, ([charId]) => snapshotValues(stateManager.getSheet(charId)?.traits));

        // ---------- custom entries (party-wide free text) ----------
        wrapMethod(stateManager, "updateCustom", (_args, ok, prev) => {
            if (!ok || !prev || !allowed("notify_stats")) return;
            const res = changedEntry(stateManager.getData()?.custom, prev);
            if (res) emit(textChangeLine("", res), 16000, true);
        }, () => snapshotValues(stateManager.getData()?.custom));

        // ---------- items ----------
        wrapMethod(stateManager, "addItem", ([charId, { name, qty = 1 } = {}], ok) => {
            if (!ok || !allowed("notify_items") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")} gained ${hl.val(name)} ${hl.pos(`x${signed(qty)}`)}`, 14000, true);
        });
        wrapMethod(stateManager, "removeItem", ([charId, name, qty = null], ok) => {
            if (!ok || !allowed("notify_items") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")} lost ${hl.val(name)}${qty != null ? ` ${hl.neg(`x${qty}`)}` : ""}`, 14000, true);
        });

        // ---------- skills used (cooldown started) ----------
        wrapMethod(stateManager, "useSkill", ([charId, skillName], ok) => {
            if (!ok || !allowed("notify_skills") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")} used ${hl.val(skillName)}`, 14000, true);
        });

        // ---------- skills / passives earned (sheet entries added) ----------
        // Covers skill tree unlocks, LLM-granted skills and manual additions —
        // anything that lands a skill/passive entry on a PARTY sheet.
        wrapMethod(stateManager, "addEntry", ([characterId, type, overrides = {}]) => {
            if (overrides?.silent) return; // manual sheet edit / tree unlock
            if (type !== "skill" && type !== "passive") return;
            if (!allowed("notify_skills") || !stateManager.getCharacter(characterId)) return;
            const char = stateManager.getCharacter(characterId);
            emit(`${hl.name(char.name)} earned ${hl.val(type)}: ${hl.val(overrides.name ?? "?")}`, 16000, true);
        });

        // ---------- EXP & level-ups ----------
        wrapMethod(progression, "grantExp", ([characterId, amount, opts = {}], result) => {
            if (opts?.silent) return; // manual EXP edit — user's own click
            if (!result?.applied) return;
            if (!allowed("notify_progression") || !actorAllowed(characterId)) return;
            const char = stateManager.getSheet(characterId);
            if (!char) return;
            if (result.levels > 0) {
                const track = progression.trackOf(char);
                emit(`${hl.name(char.name)} reached ${hl.pos(`level ${track.level}`)}! ${hl.pos(`${signed(amount)} EXP`)}, ${hl.dim(`${track.skill_points} skill point(s) available`)}`, 18000, true);
            } else {
                emit(`${hl.name(char.name)} gained ${hl.pos(`${signed(amount)} EXP`)}`, 14000, true);
            }
        });

        // ---------- character states (death, knockout, recovery) ----------
        wrapMethod(stateManager, "setState", ([idOrName, mode, reason, opts = {}], result) => {
            if (opts?.silent) return; // manual state edit
            if (!result || !allowed("notify_states") || !actorAllowed(result.id)) return;
            if (mode === "dead") {
                emit(`☠ ${hl.name(result.name)} has died${reason ? hl.dim(` — ${reason}`) : ""}`, 18000, true);
            } else if (mode === "ko") {
                emit(`${hl.name(result.name)} was knocked out${reason ? hl.dim(` — ${reason}`) : ""}`, 16000, true);
            } else {
                emit(`${hl.name(result.name)}: ${hl.val(mode)}`, 16000, true);
            }
        });
        wrapMethod(stateManager, "clearState", ([idOrName, opts = {}], result) => {
            if (opts?.silent) return; // manual revive — user's own click
            if (!result || !allowed("notify_states") || !actorAllowed(result.id)) return;
            emit(`${hl.name(result.name)} recovered`, 14000, true);
        });

        // ---------- status effects ----------
        wrapMethod(stateManager, "updateStatus", ([charId, { name, modifiers } = {}], ok) => {
            if (!ok || !allowed("notify_states") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")}: ${hl.val(name)} applied${modifiers ? hl.dim(` (${modifiers})`) : ""}`, 14000, true);
        });
        wrapMethod(stateManager, "removeStatusByName", ([charId, name], ok) => {
            if (!ok || !allowed("notify_states") || !actorAllowed(charId)) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")}: ${hl.val(name)} ended`, 14000, true);
        });

        // ---------- bonds (where NPCs stand with the player) ----------
        const bondShifts = shifts => {
            const defs = bondDefs(stateManager.getData());
            return defs.filter(x => shifts?.[x.id]).map(x => (shifts[x.id] > 0 ? hl.pos : hl.neg)(`${x.name} ${signed(shifts[x.id])}`)).join(" ");
        };
        const stageName = key => stageDef(key)?.name ?? key;
        wrapMethod(stateManager, "applyBondStatus", ([charId], res) => {
            if (!res || !allowed("notify_bonds")) return;
            const char = stateManager.getSheet(charId);
            const verb = res.action === "new" ? "new thread" : "thread updated";
            const moved = bondShifts(res.shifts);
            emit(`${hl.name(char?.name ?? "?")} · ${verb}: ${hl.val(res.status.name)}${moved ? ` ${moved}` : ""}${res.settled ? ` ${hl.dim(`(${res.settled} settled)`)}` : ""}`, 16000, true);
        });
        wrapMethod(stateManager, "applyBondStage", ([charId], res) => {
            if (!res || res.rejected || !allowed("notify_bonds")) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")} · ${hl.dim(stageName(res.from))} → ${hl.val(stageName(res.to))}`, 16000, true);
        });
        wrapMethod(stateManager, "reviewBondStages", (args, moves) => {
            if (!allowed("notify_bonds")) return;
            for (const m of moves || []) {
                if (m.to) emit(`${hl.name(m.name)} · ${hl.dim(stageName(m.from))} → ${hl.val(stageName(m.to))}`, 16000, true);
                if (m.graduated) emit(`${hl.name(m.name)} · ${hl.val(stageName(stateManager.getSheet(m.id)?.bond?.stage))} ${hl.dim("settled — no longer injected")}`, 14000, true);
            }
        });
        wrapMethod(stateManager, "endBondStatus", ([charId], res) => {
            if (!res || !allowed("notify_bonds")) return;
            const char = stateManager.getSheet(charId);
            const moved = bondShifts(res.shifts);
            emit(`${hl.name(char?.name ?? "?")}: ${hl.val(res.status.name)} resolved${moved ? ` ${moved}` : ""}`, 14000, true);
        });
        wrapMethod(stateManager, "setBondLabel", ([charId, label], ok) => {
            if (!ok || !allowed("notify_bonds")) return;
            const char = stateManager.getSheet(charId);
            emit(`${hl.name(char?.name ?? "?")} · relationship: ${hl.val(label)}`, 14000, true);
        });
        wrapMethod(stateManager, "tickBonds", (args, settled) => {
            if (!allowed("notify_bonds")) return;
            for (const s of settled || []) {
                emit(`${hl.name(s.name)}: ${s.settled.map(n => hl.val(n)).join(", ")} ${hl.dim("settled for good")}`, 12000, true);
            }
        });

        // ---------- time (clock, plans) ----------
        // Minute-scale advances stay quiet; only day changes and real skips.
        wrapMethod(stateManager, "setClock", ([date, time, opts = {}], clock) => {
            if (opts?.silent || !clock || !allowed("notify_chrono")) return;
            emit(`🕑 Clock set: ${hl.val(`${weekday(clock)} ${clock.date} ${clock.time}`)}`, 14000, true);
        });
        wrapMethod(stateManager, "advanceClock", ([minutes, opts = {}], res) => {
            if (opts?.silent || !res || !allowed("notify_chrono")) return;
            if (res.dayChanged) emit(`🌅 A new day: ${hl.val(`${weekday(res.to)} ${res.to.date}`)} ${hl.dim(`${res.to.time} (+${formatDuration(res.minutes)})`)}`, 16000, true);
            else if (res.minutes >= 60) emit(`🕑 Time passes: ${hl.pos(`+${formatDuration(res.minutes)}`)} ${hl.dim(`→ ${res.to.time}`)}`, 14000, true);
        });
        const when = p => planWhenText(p) || "no set day";
        wrapMethod(stateManager, "addPlan", ([fields, opts = {}], res) => {
            if (opts?.silent || !res?.created || !allowed("notify_chrono")) return;
            emit(`📅 New plan: ${hl.val(res.plan.title)} ${hl.dim(`(${when(res.plan)})`)}`, 16000, true);
        });
        wrapMethod(stateManager, "updatePlan", ([title, fields, opts = {}], plan) => {
            if (opts?.silent || !plan || !allowed("notify_chrono")) return;
            emit(`📅 Plan changed: ${hl.val(plan.title)} ${hl.dim(`(${when(plan)})`)}`, 14000, true);
        });
        wrapMethod(stateManager, "resolvePlan", ([titleOrId, outcome, opts = {}], plan) => {
            if (opts?.silent || !plan || !allowed("notify_chrono")) return;
            if (plan.status === "kept") emit(`📅 Plan kept: ${hl.pos(plan.title)}`, 14000, true);
            else if (plan.status === "missed") emit(`📅 Plan missed: ${hl.neg(plan.title)}`, 16000, true);
            else if (plan.status === "cancelled") emit(`📅 Plan cancelled: ${hl.neg(plan.title)}`, 14000, true);
        });

        // ---------- roster rotation ----------
        wrapMethod(stateManager, "applyRotation", (args, moved) => {
            if (!allowed("notify_states")) return;
            if (moved?.out?.length) emit(`To the roster: ${moved.out.map(n => hl.name(n)).join(", ")}`, 14000, true);
            if (moved?.in?.length) emit(`Back in the party: ${moved.in.map(n => hl.name(n)).join(", ")}`, 14000, true);
        });

        // ---------- true-RNG dice rolls (valueResolver) ----------
        // The parser emits one event per dice expression it rolls — the
        // player sees every honest roll the LLM delegated to the engine.
        onDiceRoll(({ expr, total, detail }) => {
            if (!allowed("notify_dice")) return;
            emit(`🎲 Dice Rolled ${hl.val(expr)} ${hl.pos(`→ ${total}`)}${detail ? hl.dim(` (${detail})`) : ""}`, 16000, true);
        });

        logDebug("notifications: wired to state mutations");
    },
};

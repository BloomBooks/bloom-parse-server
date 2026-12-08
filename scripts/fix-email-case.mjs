// Make each Parse _User's `email` equal its `username` when the two differ only in letter case
// (BL-17098). Bloom's upload dialog compares the book's uploader (the username) with the
// signed-in email case-sensitively, so such users are offered "Change the official uploader"
// on their own books, and accepting it removes their own write entry from the book's ACL.
//
// Usage (PowerShell, from the repo root):
//   $env:PARSE_MASTER_KEY = "<master key>"   # the read-only master key is enough for a report
//   node scripts/fix-email-case.mjs                        # report only; changes nothing
//   node scripts/fix-email-case.mjs --apply --expect <n>   # change the n accounts the report listed
//
// The server defaults to production. For develop, also set:
//   $env:PARSE_URL = "https://dev-server.bloomlibrary.org/parse"
//   $env:PARSE_APP_ID = "yrXftBF6mbAuVu3fO6LnhCJiHxZPIdE7gl1DUVGR"
// The first line of output names the server; check it before applying.
// Optional: --log-dir <folder> (default %USERPROFILE%\bloom-email-case-fixes).
// Accounts whose email is a different address are reported and never changed, as are
// accounts whose lowercase address another account already uses.
// --apply refuses to run unless --expect matches the number of accounts it is about to change.
// It records each account in the log before changing it, with the server's URL, so a change can
// be undone by setting `email` back to `oldEmail`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PARSE_URL = process.env.PARSE_URL || "https://server.bloomlibrary.org/parse";
const APP_ID = process.env.PARSE_APP_ID || "R6qNTeumQXjJCMutAJYAwPtip1qBulkFyLefkCE5";
const MASTER_KEY = process.env.PARSE_MASTER_KEY;
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const argValue = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const expected = argValue("--expect");
const logDir = argValue("--log-dir") || path.join(os.homedir(), "bloom-email-case-fixes");

// process.exit() is safe only here, before any socket opens. Later exits go through
// process.exitCode: on Windows, process.exit() while fetch's sockets are still closing aborts
// Node with a libuv assertion.
if (!MASTER_KEY) {
    console.error("Set PARSE_MASTER_KEY to the Parse server's master key.");
    process.exit(2);
}
if (apply && !/^\d+$/.test(expected ?? "")) {
    console.error("--apply needs --expect <n>, where n is the number of accounts the report listed to change.");
    process.exit(2);
}
const headers = {
    "X-Parse-Application-Id": APP_ID,
    "X-Parse-Master-Key": MASTER_KEY,
    "Content-Type": "application/json",
};

async function call(method, urlPath, body) {
    const r = await fetch(PARSE_URL + urlPath, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${urlPath} -> ${r.status} ${text}`);
    return JSON.parse(text);
}

// Paged by objectId, which is unique, so no account is lost at a page boundary.
async function allUsers() {
    const users = [];
    let last = "";
    for (;;) {
        const { results } = await call("POST", "/classes/_User", {
            _method: "GET",
            where: last ? { objectId: { $gt: last } } : {},
            order: "objectId",
            limit: 1000,
            keys: "username,email",
        });
        if (!results.length) return users;
        users.push(...results);
        last = results[results.length - 1].objectId;
    }
}

console.log(`Server: ${PARSE_URL}`);
const users = await allUsers();
if (!users.some((u) => u.email)) {
    // A key that is not this server's master key is treated as an ordinary client, which may
    // list users but never sees their email; the report would wrongly say there is nothing to fix.
    console.error("No account came back with an email, so PARSE_MASTER_KEY is not this server's master key. Nothing was changed.");
    process.exitCode = 2;
} else {
    await run(users);
}

async function run(users) {
    // Every account that owns an address, as username or email, ignoring case.
    const owners = new Map();
    for (const u of users) {
        for (const a of [u.username, u.email]) {
            if (!a) continue;
            const k = a.toLowerCase();
            if (!owners.has(k)) owners.set(k, new Set());
            owners.get(k).add(u.objectId);
        }
    }

    const toFix = [];
    const duplicates = [];
    const differentAddress = [];
    for (const u of users) {
        if (!u.email || u.email === u.username) continue;
        if (u.email.toLowerCase() !== u.username.toLowerCase()) {
            differentAddress.push(u);
            continue;
        }
        const others = [...owners.get(u.username.toLowerCase())].filter((id) => id !== u.objectId);
        if (others.length) duplicates.push({ ...u, others });
        else toFix.push(u);
    }

    console.log(`Accounts: ${users.length}`);
    console.log(`\nTo change (email differs from username only in case): ${toFix.length}`);
    for (const u of toFix) console.log(`  ${u.objectId}  ${u.email}  ->  ${u.username}`);
    if (duplicates.length) {
        console.log(`\nSkipped, because another account uses the same address (look at these by hand): ${duplicates.length}`);
        for (const u of duplicates) console.log(`  ${u.objectId}  ${u.email}  (also: ${u.others.join(", ")})`);
    }
    console.log(`\nEmail is a different address; not changed: ${differentAddress.length}`);
    for (const u of differentAddress) console.log(`  ${u.objectId}  username ${u.username}  email ${u.email}`);

    if (!apply) {
        console.log(
            toFix.length
                ? `\nReport only. To change the ${toFix.length} accounts listed under "To change", run again with --apply --expect ${toFix.length}.`
                : "\nReport only. There is nothing to change."
        );
        return;
    }
    if (toFix.length !== Number(expected)) {
        console.error(`\n--expect ${expected} does not match the ${toFix.length} accounts found now. Nothing was changed; run the report again.`);
        process.exitCode = 2;
        return;
    }
    if (!toFix.length) {
        console.log("\nThere is nothing to change.");
        return;
    }
    await applyChanges(toFix);
}

async function applyChanges(toFix) {
    fs.mkdirSync(logDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const logPath = path.join(logDir, `email-case-changes-${startedAt.replace(/[:.]/g, "-")}.json`);
    const log = { server: PARSE_URL, startedAt, changes: [] };
    const save = () => fs.writeFileSync(logPath, JSON.stringify(log, null, 1));
    let changed = 0;
    let failed = 0;
    for (const u of toFix) {
        // Recorded before the PUT, so the old value survives even if the PUT succeeds and the
        // read-back fails.
        const entry = { objectId: u.objectId, oldEmail: u.email, newEmail: u.username, status: "pending" };
        log.changes.push(entry);
        save();
        try {
            await call("PUT", `/users/${u.objectId}`, { email: u.username });
            const after = await call("GET", `/users/${u.objectId}?keys=email`);
            if (after.email !== u.username) throw new Error(`read back ${after.email}`);
            entry.status = "changed";
            changed++;
        } catch (e) {
            entry.status = `failed: ${e.message}`;
            failed++;
            console.error(`  FAILED ${u.objectId}: ${e.message}`);
        }
        save();
    }
    console.log(`\nChanged ${changed}, failed ${failed}. Each account is recorded in ${logPath}`);
    process.exitCode = failed ? 1 : 0;
}

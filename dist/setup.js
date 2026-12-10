#!/usr/bin/env node
/**
 * restaurant-mcp setup -- run by a person in a terminal.
 *
 * Credentials are typed or pasted here and written straight to the local
 * credential store. They are never printed, and no MCP tool accepts them, so
 * they stay out of any agent's context.
 *
 *   npm run setup                      Resy, then optionally OpenTable
 *   npm run setup -- resy              Resy API key and login
 *   npm run setup -- opentable         Paste an OpenTable browser session
 *   npm run setup -- status            Show what is stored (never the values)
 */
import { createInterface } from 'readline';
import { deleteCredential, getCredential, getOpenTableAuthStatus, getResyAuthStatus, getStorageMode, setCredentials, storePath, } from './credentials.js';
import { resyClient } from './platforms/resy.js';
import { openTableClient } from './platforms/opentable.js';
const OPENTABLE_URL = 'https://www.opentable.com/';
const AUTH_COOKIE = 'authCke';
// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
function requireTerminal() {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error('Setup reads credentials from the keyboard and needs an interactive terminal. ' +
            'Run it yourself in a terminal window, not through an agent or a pipe.');
    }
}
function ask(question) {
    requireTerminal();
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer.trim());
        });
    });
}
/**
 * Read a secret without echoing it. Raw mode also avoids the terminal's
 * line-length limit, which would truncate a pasted cookie string.
 */
function askSecret(question) {
    requireTerminal();
    const stdin = process.stdin;
    process.stdout.write(question);
    return new Promise((resolve, reject) => {
        let value = '';
        const finish = (fn) => {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener('data', onData);
            process.stdout.write('\n');
            fn();
        };
        const onData = (chunk) => {
            for (const ch of chunk.toString('utf8')) {
                if (ch === '\r' || ch === '\n')
                    return finish(() => resolve(value.trim()));
                if (ch === '\u0003')
                    return finish(() => reject(new Error('Cancelled.')));
                if (ch === '\u007f' || ch === '\b')
                    value = value.slice(0, -1);
                else if (ch >= ' ')
                    value += ch;
            }
        };
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on('data', onData);
    });
}
async function confirm(question, defaultYes) {
    const answer = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
    if (!answer)
        return defaultYes;
    return answer.startsWith('y');
}
// ---------------------------------------------------------------------------
// Resy
// ---------------------------------------------------------------------------
async function setupResy() {
    requireTerminal();
    console.log(`
Resy
----
Resy needs an API key and a login. To find the API key, open resy.com in a
browser while signed in, open the developer console and run:

  angular.element(document.body).injector().get('Config').apiKey
`);
    const apiKey = await askSecret('Resy API key (hidden): ');
    if (!apiKey)
        throw new Error('No API key entered; nothing was changed.');
    const email = await ask('Resy email: ');
    const password = await askSecret('Resy password (hidden): ');
    if (!email || !password)
        throw new Error('Email and password are both required; nothing was changed.');
    const previousKey = await getCredential('resy-api-key');
    await setCredentials({ 'resy-api-key': apiKey });
    try {
        // login() stores the auth token, email and password on success.
        await resyClient.login(email, password);
    }
    catch (error) {
        if (previousKey)
            await setCredentials({ 'resy-api-key': previousKey });
        else
            await deleteCredential('resy-api-key');
        const status = error?.response?.status;
        throw new Error(`Resy rejected the login${status ? ` (HTTP ${status})` : ''}. Check the API key, email and password. Nothing was changed.`);
    }
    const keepPassword = await confirm('Keep the password in the local store so expired tokens refresh automatically?', true);
    if (!keepPassword)
        await deleteCredential('resy-password');
    console.log(`Resy is set up. Stored: API key, auth token${keepPassword ? ', email and password' : ' and email'}.`);
}
// ---------------------------------------------------------------------------
// OpenTable
// ---------------------------------------------------------------------------
async function setupOpenTable() {
    requireTerminal();
    console.log(`
OpenTable
---------
OpenTable only answers requests that carry a real browser's session, and it
blocks automated browsers, so the session has to be copied over by hand.
Open ${OPENTABLE_URL} in your browser, open the developer console and run:

  copy(document.cookie)          then paste below as the cookie string
  copy(window.__CSRF_TOKEN__)    then paste below as the CSRF token

To book (not just search), also sign in and copy the value of the "${AUTH_COOKIE}"
cookie from the browser's cookie viewer (developer tools > Application > Cookies).
`);
    const cookies = await askSecret('Cookie string (hidden): ');
    const csrf = await askSecret('CSRF token (hidden): ');
    if (!cookies || !csrf)
        throw new Error('Cookie string and CSRF token are both required; nothing was changed.');
    const authCookie = await askSecret(`${AUTH_COOKIE} value (hidden, Enter to skip): `);
    await openTableClient.setSession(cookies, csrf, null, authCookie || null);
    console.log(`OpenTable session stored (${cookies.length} characters of cookies${authCookie ? ', signed in' : ''}).`);
}
// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
async function showStatus() {
    const [resy, opentable, hasSession] = await Promise.all([
        getResyAuthStatus(),
        getOpenTableAuthStatus(),
        openTableClient.isAvailable(),
    ]);
    // Read last: the calls above may have just migrated an older store.
    const mode = await getStorageMode();
    const storage = mode === 'os-keychain' ? `${storePath()} (encrypted; key in the OS keychain)`
        : mode === 'plaintext-file' ? `${storePath()} (NOT encrypted; no OS keychain available)`
            : 'nothing stored yet';
    const yn = (v) => (v ? 'yes' : 'no');
    console.log(`Storage:    ${storage}`);
    console.log(`Resy:       API key ${yn(resy.hasApiKey)}, auth token ${yn(resy.hasAuthToken)}, login ${yn(resy.hasLogin)}${resy.email ? ` (${resy.email})` : ''}`);
    console.log(`OpenTable:  session ${yn(hasSession)}, signed in ${yn(opentable.hasAuthToken)}`);
}
// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function main() {
    const args = process.argv.slice(2);
    const command = args.find((a) => !a.startsWith('-')) ?? 'all';
    switch (command) {
        case 'resy':
            await setupResy();
            break;
        case 'opentable':
            await setupOpenTable();
            break;
        case 'status':
            await showStatus();
            break;
        case 'all':
            await setupResy();
            if (await confirm('\nSet up OpenTable too?', false))
                await setupOpenTable();
            console.log('');
            await showStatus();
            break;
        default:
            throw new Error(`Unknown command "${command}". Use: resy, opentable, or status.`);
    }
}
main().then(() => process.exit(0), (error) => {
    console.error(`\n${error instanceof Error ? error.message : error}`);
    process.exit(1);
});

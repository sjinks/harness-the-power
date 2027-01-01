// Run: electron --no-sandbox --ozone-platform=headless --disable-gpu test/desktop-run-continuation.cjs
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const profile = mkdtempSync(join(tmpdir(), 'htp-continue-ui-'));
app.setPath('userData', profile);
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {Composer} from '/src/renderer/components/Composer.tsx';
import {RunStops} from '/src/renderer/components/RunStops.tsx';
import {SessionConnection} from '/src/renderer/hooks/useSession.ts';
import {AppController} from '/src/renderer/state/controller.ts';
import {useStore} from '/src/renderer/state/store.ts';
import '/src/renderer/app.css';
const app = new AppController();
const fixture = window.fixture = {requests:[],onEvent:null,deferred:Promise.withResolvers(),snapshot:{version:1,current:{id:'stop',runtimeId:'runtime',state:'stopped',startedAt:'2026-01-01T00:00:00Z'},stops:[{id:'stop',kind:'paused',reason:'Execution paused: the 10-token budget was exhausted (24 reported input/output tokens since the latest user message).',stoppedAt:'2026-01-01T00:01:00Z',recoverable:true}]}};
const native = {state:async()=>({tasks:[],modelId:'mock/scripted'}),listMessages:async()=>({messages:[]}),getPermissions:async()=>({}),subscribe:async(options)=>{fixture.onEvent=options.onEvent;return {unsubscribe(){}};}};
const api = {mastra:{getAgentController:()=>({session:()=>native})},resumeSession:async()=>undefined,goal:async()=>null,sessionRouting:async()=>({turns:[]}),contextWindow:async()=>null,runStatus:async()=>structuredClone(fixture.snapshot),continueSession:async(...args)=>{
    fixture.requests.push(args);
    await fixture.deferred.promise;
    fixture.snapshot={...fixture.snapshot,current:{id:'new-run',runtimeId:'runtime',state:'running',startedAt:'2026-01-01T00:02:00Z'}};
    fixture.onEvent({type:'agent_start'});
}};
Object.defineProperty(app,'api',{value:api});
const connection = fixture.connection = new SessionConnection(api,{controllerId:'controller',threadId:'thread',workspacePath:'/workspace',onChanged(){},onError(error){throw new Error(error);}});
function Fixture(){
    const view=useStore(connection.view);
    return React.createElement(React.Fragment,null,React.createElement(RunStops,{connection,view,blocked:false}),React.createElement(Composer,{app,session:{connection,view},placeholder:'Unsent draft'}));
}
await connection.open();
createRoot(document.getElementById('root')).render(React.createElement(Fixture));
`;

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const server = await createServer({
        configFile: false,
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'continuation-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0continuation-fixture.js';
                },
                load(id) {
                    if (id === '\0continuation-fixture.js') return entry;
                },
                configureServer(server) {
                    server.middlewares.use((req, res, next) => {
                        if (req.url !== '/') return next();
                        res.setHeader('Content-Type', 'text/html');
                        res.end('<div id="root"></div><script type="module" src="/__fixture.js"></script>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({
        show: false,
        width: 1000,
        height: 800,
        webPreferences: { backgroundThrottling: false },
    });

    window.webContents.on('console-message', (event) => console.error(event.message));
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (code, label) => {
        const start = performance.now();

        while (!(await evaluate(code))) {
            if (performance.now() - start > 10000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        window.webContents.enableDeviceEmulation({
            screenPosition: 'desktop',
            screenSize: { width: 1000, height: 800 },
            viewPosition: { x: 0, y: 0 },
            viewSize: { width: 1000, height: 800 },
            deviceScaleFactor: 1,
            scale: 1,
        });
        await wait(
            'Boolean(document.querySelector("[aria-label=\\"Continue stopped session\\"]"))',
            'restored continuation',
        );
        await evaluate(`{
            const textarea=document.querySelector('textarea');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(textarea,'Keep this unsent draft');
            textarea.dispatchEvent(new Event('input',{bubbles:true}));
            const button=document.querySelector('[aria-label="Continue stopped session"]');button.click();button.click();
        }`);
        await wait(
            'document.querySelector("[aria-label=\\"Continue stopped session\\"]")?.disabled && fixture.requests.length===1',
            'single pending continuation',
        );
        assert.ok(await evaluate('document.body.innerText.includes("Starting continuation")'));
        await evaluate('fixture.deferred.reject(new Error("Temporary continuation failure"))');
        await wait(
            'document.body.innerText.includes("You can retry") && !document.querySelector("[aria-label=\\"Continue stopped session\\"]").disabled',
            'retryable error',
        );
        assert.equal(await evaluate('document.querySelector("textarea").value'), 'Keep this unsent draft');
        await evaluate(
            'fixture.deferred=Promise.withResolvers();document.querySelector("[aria-label=\\"Continue stopped session\\"]").focus()',
        );
        window.webContents.debugger.attach('1.3');
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

        for (const type of ['keyDown', 'char', 'keyUp']) {
            await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
                type,
                key: 'Enter',
                code: 'Enter',
                windowsVirtualKeyCode: 13,
                ...(type === 'char' ? { text: '\r' } : {}),
            });
        }

        await wait('fixture.requests.length===2', 'keyboard continuation');
        await evaluate('fixture.deferred.resolve()');
        await wait(
            'fixture.connection.view.state.running && !document.querySelector("[aria-label=\\"Continue stopped session\\"]")',
            'running continuation',
        );
        assert.equal(await evaluate('document.querySelector("textarea").value'), 'Keep this unsent draft');
        assert.deepEqual(await evaluate('fixture.requests'), [
            ['thread', 'stop', '/workspace'],
            ['thread', 'stop', '/workspace'],
        ]);
        assert.equal(await evaluate('document.querySelectorAll("[data-stop-id=stop]").length'), 1);
        console.log(
            'Continue UI: restored reason, pending/duplicate suppression, retryable failure, keyboard activation, same-session recovery and unsent composer preservation passed.',
        );
    } finally {
        window.destroy();
        await server.close();
    }
}

run()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        app.exit(process.exitCode ?? 0);
    });

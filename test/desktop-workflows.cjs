// Actual workspace actions and workflow history view with a synthetic HTTP transport.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const process = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { URL } = require('node:url');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-workflows-ui-'));
app.setPath('userData', profile);

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { EditorArea } from '/src/renderer/components/EditorArea.tsx';
import { Sidebar } from '/src/renderer/components/Sidebar.tsx';
import { AppController } from '/src/renderer/state/controller.ts';
import 'cybercore-css/dist/cybercore.min.css';
import '/src/renderer/app.css';

const app = new AppController();
const workspace = {path:'/fixture/repo', name:'Repository',branch:'main',controllerId:'repo',trusted:true,trustReasons:[]};
const template = {id:'htp.software-factory/workflow/repository-preflight',version:1,name:'Repository preflight',description:'Inspect Git metadata',executionContext:'host-readonly',steps:[{id:'inspect',name:'Inspect Git metadata'}]};
const fixture = window.fixture = {app, actions:[], runs:[]};
Object.defineProperty(app,'api',{value:{
    models:async()=>({models:[],modes:[]}),
    workflowDefinitions:async(path)=>{ if(path!==workspace.path) throw Error('Wrong workspace'); return [template]; },
    workflowRuns:async(path)=>{ if(path!==workspace.path) throw Error('Wrong workspace'); return {runs:fixture.runs,hasMore:false}; },
    startWorkflow:async(request)=>{
        fixture.actions.push(request);
        const now = new Date().toISOString();
        const run = {id:request.requestId,workspacePath:request.workspacePath,definition:template,state:'succeeded',createdAt:now,updatedAt:now,steps:[{...template.steps[0],state:'succeeded',artifacts:[{id:crypto.randomUUID(),kind:'repository-preflight',branch:'main',commit:null,stagedPaths:2,deletedPaths:1,untrackedPaths:3,conflictedPaths:0}]}],events:[{id:crypto.randomUUID(),at:now,message:'Run completed.'}]};
        fixture.runs=[run]; return run;
    }
}});
window.htp={onTerminal:()=>()=>{}, terminal: async()=>{}, copyText:async()=>{}};
app.set({phase:'ready',workspaces:[workspace]});
createRoot(document.getElementById('root')).render(React.createElement('div',{className:'htp-root'},
    React.createElement('div',{className:'htp-body'},React.createElement(Sidebar,{app}),React.createElement(EditorArea,{app}))));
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
                name: 'workflows-fixture',
                resolveId(id) {
                    if (id === '/__fixture.js') return '\0workflows-fixture.js';
                },
                load(id) {
                    if (id === '\0workflows-fixture.js') return entry;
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
        width: 940,
        height: 700,
        webPreferences: { backgroundThrottling: false },
    });
    const externalRequests = [];
    window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        const url = new URL(details.url);
        const allowed = url.hostname === '127.0.0.1' || url.protocol === 'data:' || url.protocol === 'blob:';

        if (!allowed) externalRequests.push(details.url);

        callback({ cancel: !allowed });
    });
    const evaluate = (code) => window.webContents.executeJavaScript(code);
    const wait = async (condition, label) => {
        const start = performance.now();

        while (!(await evaluate(`Boolean(${condition})`))) {
            if (performance.now() - start > 10_000) throw new Error('Timed out waiting for ' + label);
            await delay(10);
        }
    };

    try {
        await server.listen();
        await window.loadURL('http://127.0.0.1:' + server.httpServer.address().port);
        await wait(`document.querySelector('[title="Workspace actions"]')`, 'workspace actions');
        await evaluate(`document.querySelector('[title="Workspace actions"]').click()`);
        await wait(
            '[...document.querySelectorAll("button,[role=menuitem]")].some(el=>el.textContent.trim()==="Workflows & runs")',
            'workflow menu',
        );
        await evaluate(
            '[...document.querySelectorAll("button,[role=menuitem]")].find(el=>el.textContent.trim()==="Workflows & runs").click()',
        );
        await wait('document.body.innerText.includes("Repository preflight")', 'workflow template');
        await evaluate(
            '[...document.querySelectorAll("button")].find(el=>el.textContent.trim()==="Run workflow").click()',
        );
        await wait(
            'document.body.innerText.includes("Staged paths") && document.body.innerText.includes("succeeded")',
            'run result',
        );
        assert.equal(await evaluate('fixture.actions.length'), 1);
        assert.equal(await evaluate('fixture.actions[0].workspacePath'), '/fixture/repo');
        await evaluate('fixture.app.set({workspaces:[]})');
        await wait('document.body.innerText.includes("This workspace is closed")', 'closed workspace');
        assert.deepEqual(externalRequests, []);
        console.log('Workflows: actual workspace action, template, run, artifact and closed workspace passed.');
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

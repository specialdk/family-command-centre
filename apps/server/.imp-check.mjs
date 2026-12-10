const t=Date.now(); await import("@simplewebauthn/server"); console.log("swa", Date.now()-t);
await import(process.cwd()+"/src/passkeys.js"); console.log("passkeys", Date.now()-t);
await import(process.cwd()+"/src/mcp.js"); console.log("mcp", Date.now()-t);
await import(process.cwd()+"/src/jade.js"); console.log("jade", Date.now()-t);

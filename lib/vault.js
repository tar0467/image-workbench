'use strict';
const {spawnSync} = require('node:child_process');
const cache = new Map();
// Key material is passed through stdin, never the command line or environment.
function transform(value, decrypt) {
  if (process.platform !== 'win32') throw Error('真实密钥需要 Windows DPAPI，未写入数据库');
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${decrypt?'Unprotect':'Protect'}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`;
  const r = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{input:value,encoding:'utf8',windowsHide:true,timeout:15000});
  if (r.status !== 0 || !r.stdout.trim()) throw Error('Windows DPAPI 失败，请使用原 Windows 账户启动。已停止写入。');
  return r.stdout.trim();
}
function protect(key) {
  if (!cache.has(key)) {
    const encoded = Buffer.from(key).toString('base64');
    const cipher = transform(encoded,false);
    if (transform(cipher,true) !== encoded) throw Error('密钥加密回读失败，已停止写入');
    cache.set(key,cipher);
  }
  return cache.get(key);
}
function unlock(provider) {
  if (!provider.keyDPAPI) return false;
  provider.apiKey = Buffer.from(transform(provider.keyDPAPI,true),'base64').toString('utf8');
  cache.set(provider.apiKey,provider.keyDPAPI);
  delete provider.keyDPAPI;
  return true;
}
function forDisk({apiKey,...p}) {
  if (!apiKey || p.type==='mock') return {...p,apiKey};
  return {...p,keyDPAPI:protect(apiKey)};
}
module.exports={unlock,forDisk,protect};

import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

describe('isolated runtime proof RPC facts', () => {
  it('reads full captured bytecode without the per-environment-variable spawn limit', () => {
    const directory=mkdtempSync(join(tmpdir(),'gateway-rpc-file-test-'));
    try {
      const path=join(directory,'facts.json');
      const code='0x'+'60'.repeat(200000);
      writeFileSync(path,JSON.stringify({schemaVersion:1,blockNumber:'0x1',code:{['0x'+'1'.repeat(40)]:code},storage:{},calls:{}}),{mode:0o600});
      const result=spawnSync(process.execPath,['--import',resolve('scripts/reliability/controlled-network.mjs'),'--input-type=module','-e',
        `const response=await fetch('https://rpc.reliability.invalid/',{body:JSON.stringify({id:1,method:'eth_getCode',params:['0x'+'1'.repeat(40),'0x1']})});process.stdout.write(String((await response.json()).result.length));`],
        {encoding:'utf8',env:{PATH:process.env.PATH,DASKI_ISOLATED_STARTUP_PROOF:'1',DASKI_PROOF_RPC_FACTS_PATH:path,DASKI_PROOF_FACILITATOR_URL:'https://facilitator.example.invalid'}});
      expect(result.error).toBeUndefined(); expect(result.status).toBe(0); expect(result.stdout).toBe(String(code.length));
    } finally {rmSync(directory,{recursive:true,force:true});}
  });
  it('answers the OFAC SDN export with a complete document the gateway accepts', () => {
    const directory=mkdtempSync(join(tmpdir(),'gateway-sanctions-file-test-'));
    try {
      const path=join(directory,'facts.json');
      writeFileSync(path,JSON.stringify({schemaVersion:1,blockNumber:'0x1',code:{},storage:{},calls:{}}),{mode:0o600});
      const result=spawnSync(process.execPath,['--import',resolve('scripts/reliability/controlled-network.mjs'),'--import','tsx','--input-type=module','-e',
        `const {parseOfacSdnXml}=await import(${JSON.stringify(resolve('src/standardRail/sanctionsList.ts'))});const response=await fetch('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML',{redirect:'manual'});process.stdout.write(JSON.stringify(parseOfacSdnXml(await response.text()).addresses));`],
        {encoding:'utf8',env:{PATH:process.env.PATH,DASKI_ISOLATED_STARTUP_PROOF:'1',DASKI_PROOF_RPC_FACTS_PATH:path,DASKI_PROOF_FACILITATOR_URL:'https://facilitator.example.invalid'}});
      expect(result.error).toBeUndefined(); expect(result.stderr).toBe(''); expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(['0x'+'5d'.repeat(20)]);
    } finally {rmSync(directory,{recursive:true,force:true});}
  });
  it('rejects an oversized facts file before loading the runtime', () => {
    const directory=mkdtempSync(join(tmpdir(),'gateway-rpc-size-test-'));
    try {
      const path=join(directory,'facts.json');writeFileSync(path,'{}',{mode:0o600});truncateSync(path,16*1024*1024+1);
      const result=spawnSync(process.execPath,['--import',resolve('scripts/reliability/controlled-network.mjs'),'-e',"process.stdout.write('runtime started')"],
        {encoding:'utf8',env:{PATH:process.env.PATH,DASKI_ISOLATED_STARTUP_PROOF:'1',DASKI_PROOF_RPC_FACTS_PATH:path}});
      expect(result.status).not.toBe(0);expect(result.stdout).toBe('');expect(result.stderr).toContain('bounded regular file');
    } finally {rmSync(directory,{recursive:true,force:true});}
  });
});

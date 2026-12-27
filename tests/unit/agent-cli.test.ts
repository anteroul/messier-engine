// The command line as a user runs it: scripts/messier.mjs in processes of its own (new, check, tool, run, mcp over stdio).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { check, eq } from './harness';

const root = process.env.PROJECT_ROOT!;

// ---- the command line: new, tool, run, mcp over stdio
{
  const dir = `${root}/tests/.out/agent-project`;
  rmSync(dir, { recursive: true, force: true });
  const cli = (...args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const p = spawn(process.execPath, [`${root}/scripts/messier.mjs`, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      const out = { status: null as number | null, stdout: '', stderr: '' };
      p.stdout.on('data', (d: Buffer) => (out.stdout += d.toString()));
      p.stderr.on('data', (d: Buffer) => (out.stderr += d.toString()));
      p.on('close', (status) => done({ ...out, status }));
    });
  const made = await cli('new', dir, '--name', 'Made', '--template', 'empty');
  check('messier new', made.status === 0 && existsSync(`${dir}/scenes/Main.messier`) && existsSync(`${dir}/AGENTS.md`) && existsSync(`${dir}/.messier/messier.d.ts`), made.stderr);
  // Each launch takes seconds, so the ones that only read the project go side by side; the ones that change it, in order.
  const [clean, again, usage, listed] = await Promise.all([cli('check', dir), cli('new', dir), cli('run', dir, '--seconds', 'soon'), cli('tool', dir, '--list')]);
  eq('a new project is clean', clean.status, 0);
  eq('messier new refuses a folder with files', again.status, 2);
  eq('messier run: bad usage', usage.status, 2);
  check('messier tool --list', listed.status === 0 && listed.stdout.includes('run_scene (read-only)'));
  const created = await cli('tool', dir, 'create_object', JSON.stringify({ name: 'Crate', mesh: 'cube', position: [0, 3, 0] }));
  check('messier tool runs a tool and saves', created.status === 0 && readFileSync(`${dir}/scenes/Main.messier`, 'utf8').includes('"Crate"'), created.stderr + created.stdout);
  await cli('tool', dir, 'set_rigid_body', '{"object": "Crate"}');
  const [bad, run] = await Promise.all([cli('tool', dir, 'set_transform', '{"object": "Nope"}'), cli('run', dir, '--seconds', '1', '--watch', 'Crate', '--json')]);
  eq('messier tool fails on a bad call', bad.status, 1);
  const report = JSON.parse(run.stdout || '{}');
  check('messier run: a crate with nothing under it falls', run.status === 0 && report.objects?.[0]?.position[1] < 0, run.stderr + run.stdout);

  // MCP over stdio, as a coding agent's client talks to it.
  const child = spawn(process.execPath, [`${root}/scripts/messier.mjs`, 'mcp', dir], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const replies = new Map<number, Record<string, unknown>>();
  let buffer = '';
  let stray = '';
  const arrived = new Promise<void>((done) => {
    child.stdout.on('data', (d: Buffer) => {
      buffer += d.toString();
      for (let i; (i = buffer.indexOf('\n')) >= 0; ) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          replies.set(msg.id, msg);
        } catch {
          stray += line;
        }
        if (replies.size === 3) done();
      }
    });
  });
  const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_scene', arguments: { seconds: 0.5, watch: ['Crate'] } } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((done) => (timer = setTimeout(done, 60000)));
  await Promise.race([arrived, timeout]);
  clearTimeout(timer); // or the finished test waits for it
  child.stdin.end();
  const exited = await new Promise<number | null>((done) => child.on('exit', done));
  const init = replies.get(1)?.result as { protocolVersion: string } | undefined;
  const tools = (replies.get(2)?.result as { tools: unknown[] } | undefined)?.tools ?? [];
  const ran = replies.get(3)?.result as { content: { text: string }[]; isError: boolean } | undefined;
  check('mcp: initialize over stdio', init?.protocolVersion === '2025-06-18');
  check('mcp: tools/list over stdio', tools.length > 30, String(tools.length));
  check('mcp: tools/call over stdio', ran?.isError === false && JSON.parse(ran.content[0].text).objects[0].ref === 'Crate', JSON.stringify(ran));
  eq('mcp: nothing but JSON-RPC on stdout', stray, '');
  eq('mcp: exits when stdin closes', exited, 0);
}


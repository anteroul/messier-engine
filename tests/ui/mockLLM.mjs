// A stand-in for the AI providers the editor's assistant talks to, for the UI test: an OpenAI-compatible server
// (/v1), the Anthropic API (/anthropic/v1) and OpenRouter (/openrouter: its API, its PKCE sign-in page and key
// exchange). Replies are scripted by what the last message asks; requests are recorded for the test to inspect. It
// answers CORS preflights like the real services, so the browser talks to it exactly as it would to them.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

export async function startMockLLM(port) {
  const state = {
    requests: [],
    /** The Anthropic thinking block came back with its signature on the next request. */
    replayedSignature: false,
    /** A screenshot reached the model as an image in a tool result. */
    sawImage: false,
    /** OpenRouter's sign-in: the verifier matched the challenge. */
    pkceOk: false,
  };
  let challenge = '';
  const server = createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      // Authorization can't be wildcarded: echo what the preflight asks for.
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*',
      'access-control-max-age': '600',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, `http://localhost:${port}`);
    const body = raw ? JSON.parse(raw) : null;
    state.requests.push({ path: url.pathname, body, headers: req.headers });
    const json = (status, value) => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const events = () => {
      res.writeHead(200, { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      return (event, data) => res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
    };
    const p = url.pathname;

    // ---- OpenAI-compatible (local servers, and OpenRouter's API below)
    if (p === '/v1/models') return json(200, { object: 'list', data: [{ id: 'mock-model', object: 'model' }, { id: 'mock-embedding', object: 'model' }] });
    if (p === '/v1/images/generations') {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      return json(200, { data: [{ b64_json: png }], output_format: 'png', usage: { output_tokens: 1000 } });
    }
    if (p === '/v1/chat/completions' || p === '/openrouter/api/v1/chat/completions') {
      openAIReply(body, events());
      return res.end();
    }

    // ---- OpenRouter
    if (p === '/openrouter/auth') {
      challenge = url.searchParams.get('code_challenge') ?? '';
      const back = new URL(url.searchParams.get('callback_url'));
      back.searchParams.set('code', 'mock-code');
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (p === '/openrouter/api/v1/auth/keys') {
      const digest = createHash('sha256').update(body?.code_verifier ?? '').digest('base64url');
      state.pkceOk = body?.code === 'mock-code' && body?.code_challenge_method === 'S256' && digest === challenge;
      return state.pkceOk ? json(200, { key: 'sk-or-v1-mockkey', user_id: 'user_mock' }) : json(403, { error: { code: 403, message: 'Invalid code or code_verifier' } });
    }
    if (p === '/openrouter/api/v1/key') {
      return req.headers.authorization === 'Bearer sk-or-v1-mockkey' ? json(200, { data: { label: 'Messier' } }) : json(401, { error: { code: 401, message: 'No auth credentials found' } });
    }
    if (p === '/openrouter/api/v1/models') {
      return json(200, { data: [{ id: 'mock/agent', name: 'Mock Agent', supported_parameters: ['tools'], architecture: { input_modalities: ['text'] }, context_length: 32000 }] });
    }

    // ---- Anthropic
    if (p === '/anthropic/v1/models') {
      if (req.headers['x-api-key'] !== 'sk-ant-mock') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      return json(200, {
        data: [
          {
            id: 'mock-claude',
            display_name: 'Mock Claude',
            max_tokens: 8000,
            capabilities: {
              image_input: { supported: true },
              thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: false } } },
              effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } },
            },
          },
        ],
        has_more: false,
      });
    }
    if (p === '/anthropic/v1/messages') {
      anthropicReply(body, events(), state);
      return res.end();
    }

    json(404, { error: { message: `no mock for ${p}` } });
  });
  await new Promise((resolve) => server.listen(port, resolve));
  return { url: `http://localhost:${port}`, state, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Chat Completions: a tool call for "red sphere", "delete" or "hello", a summary after tool results. */
function openAIReply(body, send) {
  const last = body.messages.at(-1);
  const chunk = (delta, finish = null) => send(null, { id: 'c1', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
  const call = (name, args) => {
    const text = JSON.stringify(args);
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: text.slice(0, 9) } }] });
    chunk({ tool_calls: [{ index: 0, function: { arguments: text.slice(9) } }] });
    chunk({}, 'tool_calls');
  };
  const ask = last.role === 'user' && typeof last.content === 'string' ? last.content : '';
  if (last.role === 'tool') {
    chunk({ role: 'assistant', content: 'Done: ' });
    chunk({ content: last.content.slice(0, 60) });
    chunk({}, 'stop');
  } else if (ask.includes('red sphere')) {
    chunk({ role: 'assistant', content: 'Adding a **red sphere**.' });
    call('create_object', { name: 'AI Sphere', mesh: 'sphere', color: [1, 0, 0, 1], position: [0, 1, 6] });
  } else if (ask.includes('try it out')) {
    call('write_script', { name: 'AIRunner', source: "import { Script } from 'messier';\nexport default class AIRunner extends Script {\n  start() { localStorageProbe(); }\n  update(dt: number) { this.object.transform.position[0] += dt; }\n}\nfunction localStorageProbe() { console.log(typeof localStorage, typeof document); }\n" });
  } else if (ask.includes('attach it')) {
    call('add_behaviour', { object: 'Torus', behaviour: 'AIRunner' });
  } else if (ask.includes('play it')) {
    call('run_scene', { seconds: 1, watch: ['Torus'] });
  } else if (ask.includes('paint bricks')) {
    call('generate_image', { name: 'Bricks', prompt: 'old red bricks', use: 'texture' });
  } else if (ask.includes('check it')) {
    call('check_project', {});
  } else if (ask.includes('delete')) {
    call('delete_objects', { objects: ['AI Sphere'] });
  } else {
    chunk({ role: 'assistant', content: 'Hello from the mock.' });
    chunk({}, 'stop');
  }
  send(null, { id: 'c1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 1200, completion_tokens: 40 } });
  send(null, '[DONE]');
}

/** The Messages API: thinking, text and a tool call for "red cube" or "look", a short answer after the results. */
function anthropicReply(body, send, state) {
  const messages = body.messages;
  const last = messages.at(-1);
  const results = Array.isArray(last.content) ? last.content.filter((b) => b.type === 'tool_result') : [];
  const text = Array.isArray(last.content) ? last.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : String(last.content);
  send('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'mock-claude', content: [], stop_reason: null, usage: { input_tokens: 900, output_tokens: 1 } } });
  let index = 0;
  const block = (start, deltas) => {
    send('content_block_start', { type: 'content_block_start', index, content_block: start });
    for (const d of deltas) send('content_block_delta', { type: 'content_block_delta', index, delta: d });
    send('content_block_stop', { type: 'content_block_stop', index });
    index++;
  };
  const say = (t) => block({ type: 'text', text: '' }, [{ type: 'text_delta', text: t.slice(0, 5) }, { type: 'text_delta', text: t.slice(5) }]);
  const tool = (name, input) => {
    const json = JSON.stringify(input);
    block({ type: 'tool_use', id: `toolu_${name}`, name, input: {} }, [{ type: 'input_json_delta', partial_json: json.slice(0, 7) }, { type: 'input_json_delta', partial_json: json.slice(7) }]);
  };
  let stop = 'end_turn';
  if (results.length) {
    const previous = messages.at(-2);
    if (previous?.role === 'assistant' && previous.content[0]?.type === 'thinking' && previous.content[0].signature === 'mock-sig') state.replayedSignature = true;
    for (const r of results) {
      if (Array.isArray(r.content) && r.content.some((c) => c.type === 'image' && c.source?.media_type === 'image/jpeg' && c.source.data.length > 1000)) state.sawImage = true;
    }
    say(state.sawImage ? 'Looks good.' : 'Made it.');
  } else if (text.includes('red cube')) {
    block({ type: 'thinking', thinking: '', signature: '' }, [{ type: 'thinking_delta', thinking: 'A cube, red, near the middle.' }, { type: 'signature_delta', signature: 'mock-sig' }]);
    say('Adding a red cube.');
    tool('create_object', { name: 'Claude Cube', mesh: 'cube', color: [1, 0, 0, 1], position: [2, 0.5, 6] });
    stop = 'tool_use';
  } else if (text.includes('look')) {
    tool('screenshot', { view: 'editor' });
    stop = 'tool_use';
  } else say('Hello.');
  send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 30 } });
  send('message_stop', { type: 'message_stop' });
}

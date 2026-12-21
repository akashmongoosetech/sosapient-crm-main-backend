import { env } from './src/config/env.js';
import { GoogleGenAI } from '@google/genai';
const ai = new GoogleGenAI({ apiKey: env.ai.geminiApiKey });
try {
  const list = await ai.models.list();
  const names = [];
  for await (const m of list) names.push(m.name);
  const interesting = names.filter((n) => /flash|pro|hydrogen/i.test(n));
  console.log('total models:', names.length);
  console.log(interesting.join('\n'));
} catch (e) {
  console.log('list failed:', String(e?.message || e).slice(0, 300));
}

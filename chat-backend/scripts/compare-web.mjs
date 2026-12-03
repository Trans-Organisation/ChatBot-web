#!/usr/bin/env node
// Non-régression du chat web : pose les mêmes questions à deux backends et affiche les réponses côte à côte.
// Usage : node scripts/compare-web.mjs <URL_ANCIENNE_VERSION> <URL_NOUVELLE_VERSION>
//   ex.  : node scripts/compare-web.mjs http://localhost:3998 http://localhost:3000
const [oldUrl = 'http://localhost:3998', newUrl = 'http://localhost:3000'] = process.argv.slice(2);
const run = Date.now();

// Chaque conversation est une suite de questions (pour tester aussi les relances avec historique).
const conversations = [
  { discipline: 'trail', questions: ['Quel est le matériel obligatoire pour le trail 42 km ?'] },
  { discipline: 'trail', questions: ['Quelles sont les barrières horaires de l ultra 110 km ?'] },
  { discipline: 'nordique', questions: ['Combien coûte l inscription à la Transjurassienne avec une licence FFS ?'] },
  { discipline: 'general', questions: ['Quel est le matériel obligatoire ?'] },
  { discipline: 'general', questions: ['Y a-t-il une garderie pour les enfants pendant la course ?'] },
  { discipline: 'trail', questions: ['What is the mandatory equipment for the 25 km trail?'] },
  { discipline: 'trail', questions: ['Où se garer pour le départ du 42 km ?', 'et pour les camping-cars ?'] },
  { discipline: 'general', questions: ['Quelle est la différence entre le Marathon Franco-Suisse et le trail 42 km ?'] },
];

async function ask(baseUrl, sessionId, content, discipline) {
  const res = await fetch(`${baseUrl}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, content, discipline }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, reply: body.reply ?? JSON.stringify(body) };
}

const normalize = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const numbers = (s) => [...new Set(s.match(/\d+(?:[.,]\d+)?/g) ?? [])].sort().join(' ');
const indent = (s) => s.replace(/^/gm, '    │ ');

let identical = 0, sameFacts = 0, different = 0, errors = 0;
for (const [i, conv] of conversations.entries()) {
  const sOld = `compare-old-${run}-${i}`, sNew = `compare-new-${run}-${i}`;
  for (const q of conv.questions) {
    const [a, b] = await Promise.all([ask(oldUrl, sOld, q, conv.discipline), ask(newUrl, sNew, q, conv.discipline)]);
    console.log('═'.repeat(70));
    console.log(`▶ [${conv.discipline}] ${q}`);
    if (a.status !== 201 || b.status !== 201) {
      errors++;
      console.log(`  ❌ HTTP ancien=${a.status} nouveau=${b.status}`);
      continue;
    }
    if (normalize(a.reply) === normalize(b.reply)) {
      identical++;
      console.log('  ✅ Réponses identiques');
      console.log(indent(b.reply));
    } else if (numbers(a.reply) === numbers(b.reply)) {
      sameFacts++;
      console.log('  🟡 Formulation différente, mêmes chiffres (variation normale du modèle) — à relire :');
      console.log('  ANCIENNE :'); console.log(indent(a.reply));
      console.log('  NOUVELLE :'); console.log(indent(b.reply));
    } else {
      different++;
      console.log('  🔴 Réponses différentes — à relire attentivement :');
      console.log('  ANCIENNE :'); console.log(indent(a.reply));
      console.log('  NOUVELLE :'); console.log(indent(b.reply));
    }
  }
}
console.log('═'.repeat(70));
console.log(`✅ identiques : ${identical}   🟡 mêmes chiffres : ${sameFacts}   🔴 différentes : ${different}   ❌ erreurs : ${errors}`);

const { Queue } = require('bullmq');
const Redis = require('ioredis');

(async () => {
  const redis = new Redis({ host: 'localhost', port: 6379 });
  const qname = 'whatsapp-messages-237654347627';
  const q = new Queue(qname, { connection: redis });

  // Échantillon de 10 jobs en wait
  const sample = await q.getWaiting(0, 9);
  const templates = {};
  for (const job of sample) {
    const t = job.data?.template_name || '(aucun)';
    templates[t] = (templates[t] || 0) + 1;
  }
  console.log('Échantillon 10 jobs en wait :');
  console.log(templates);
  console.log(`\nTotal waiting : ${await q.getWaitingCount()}`);
  console.log(`Total active  : ${await q.getActiveCount()}`);
  console.log(`Total delayed : ${await q.getDelayedCount()}`);
  console.log(`Total failed  : ${await q.getFailedCount()}`);
  process.exit(0);
})();

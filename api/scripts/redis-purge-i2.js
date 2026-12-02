const { Queue } = require('bullmq');
const Redis = require('ioredis');

const QUEUES = [
  'whatsapp-messages-237654347627',
  'whatsapp-messages-237697519248',
];

(async () => {
  const redis = new Redis({ host: 'localhost', port: 6379 });

  for (const qname of QUEUES) {
    const q = new Queue(qname, { connection: redis });
    const [w, a, d] = await Promise.all([
      q.getWaitingCount(), q.getActiveCount(), q.getDelayedCount(),
    ]);
    console.log(`\n[${qname}] avant : wait=${w} active=${a} delayed=${d}`);

    if (w + a + d > 0) {
      await q.obliterate({ force: true });
      console.log(`✅ ${qname} oblitérée`);

      const leftovers = await redis.keys(`bull:${qname}:*`);
      if (leftovers.length > 0) await redis.del(...leftovers);
      console.log(`   ${leftovers.length} clés résiduelles supprimées`);
    } else {
      console.log(`   rien à faire`);
    }
  }
  process.exit(0);
})();

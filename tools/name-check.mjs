const names = ['release-gate', 'ship-gate', 'releasecheck', 'gatekeep'];
const results = {};

for (const name of names) {
  try {
    const res = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
      signal: AbortSignal.timeout(15000)
    });
    if (res.status === 404) {
      results[name] = { status: res.status, verdict: 'AVAILABLE' };
    } else if (res.status === 200) {
      const j = await res.json();
      results[name] = {
        status: 200,
        verdict: 'TAKEN',
        'dist-tags': j['dist-tags'] || null,
        description: (j.description || '').slice(0, 80),
        modified: j.time ? j.time.modified : null
      };
    } else {
      results[name] = { status: res.status, verdict: 'UNKNOWN' };
    }
  } catch (e) {
    results[name] = { verdict: 'NETWORK_ERROR', error: e.message };
  }
}

console.log(JSON.stringify(results, null, 2));

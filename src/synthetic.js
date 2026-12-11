export function syntheticLine(i) {
  const day = 1 + Math.floor(i / 1440), date = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10).replaceAll('-', '/');
  const minute = i % 1440, clock = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  return `${minute === 0 ? date + '\n' : ''}${clock}\t${i % 2 ? '乙' : '甲'}\t人工訊息 ${i}：測試分塊、重複匯入與跨日 🙂\n`;
}
export async function syntheticBlob(count, extra = 0) {
  const parts = ['[LINE] Artificial benchmark\n'];
  for (let start = 0; start < count + extra; start += 10000) {
    let text = '';
    for (let i = start; i < Math.min(start + 10000, count + extra); i++) text += syntheticLine(i);
    parts.push(new Blob([text]));
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return new Blob(parts, { type: 'text/plain' });
}

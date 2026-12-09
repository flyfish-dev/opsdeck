export function yuan(value: number | null | undefined) {
  const n = Number(value ?? 0);
  return n.toLocaleString('zh-CN', { style: 'currency', currency: 'CNY' });
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

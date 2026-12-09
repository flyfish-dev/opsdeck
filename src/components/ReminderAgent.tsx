import { useEffect } from 'react';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { Api } from '../lib/api';

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export function ReminderAgent() {
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    async function tick() {
      try {
        let granted = await isPermissionGranted();
        if (!granted) {
          const permission = await requestPermission();
          granted = permission === 'granted';
        }
        if (!granted || !alive) return;
        const reminders = await Api.reminders(7);
        const today = new Date().toISOString().slice(0, 10);
        for (const r of reminders.slice(0, 5)) {
          const key = `indiebiz.notify.${today}.${r.id}`;
          if (localStorage.getItem(key)) continue;
          localStorage.setItem(key, '1');
          sendNotification({ title: `个体管家：${r.title}`, body: `${r.module}${r.dueDate ? `｜截止 ${r.dueDate}` : ''}${r.notes ? `｜${r.notes}` : ''}` });
        }
      } catch (err) {
        console.warn('reminder agent failed', err);
      }
    }
    tick();
    const timer = window.setInterval(tick, 30 * 60 * 1000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  return null;
}

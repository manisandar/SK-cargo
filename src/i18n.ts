import { useSyncExternalStore } from 'react';
import { strings, stringsEn, type Strings } from './strings';
import { stringsMy } from './strings.my';

export type Lang = 'en' | 'my';

/** Same key as the landing page, so a choice made on one carries over to the other. */
const STORAGE_KEY = 'sk_landing_lang';

function readSaved(): Lang {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'my' ? 'my' : 'en';
  } catch {
    return 'en';
  }
}

let current: Lang = readSaved();
const listeners = new Set<() => void>();

/** Copies the chosen language into the live `strings` groups (English fills any gap). */
function apply(lang: Lang) {
  for (const group of Object.keys(stringsEn) as (keyof Strings)[]) {
    Object.assign(strings[group], stringsEn[group], lang === 'my' ? stringsMy[group] : undefined);
  }
  document.documentElement.lang = lang;
}

apply(current);

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang) {
  if (lang === current) return;
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* private mode: the choice lasts until reload */
  }
  apply(lang);
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Current language; the component re-renders when it changes. */
export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, getLang);
}

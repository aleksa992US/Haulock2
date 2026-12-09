'use client';

import React, { createContext, useCallback, useContext } from 'react';
import es from './i18n/es.json';
import ru from './i18n/ru.json';

// Landing page translations. The English text is the key, so anything without a
// translation (or outside the landing page) simply renders in English.
// Spanish lives at /es and Russian at /ru (components/Haulock.tsx).
//   tr('Verify any broker')                 plain text
//   tr('{n} checks today', { n: 12 })      named values
//   <Trans k="Know who's on the <0>other end</0> of it." c={[<span className="serif italic" />]} />
//     <0>…</0> wraps text in c[0], <0/> renders c[0] as is, {0} renders v[0].
export type Locale = 'en' | 'es' | 'ru';
export const LOCALES: Locale[] = ['en', 'es', 'ru'];
export const LOCALE_LABELS: Record<Locale, string> = { en: 'English', es: 'Español', ru: 'Русский' };

const DICTS: Record<Locale, Record<string, string>> = { en: {}, es, ru };

const LocaleContext = createContext<Locale>('en');
export const LocaleProvider = LocaleContext.Provider;
export const useLocale = () => useContext(LocaleContext);

export function localeFromPath(pathname: string | null | undefined): Locale {
  const seg = (pathname || '/').split('/').filter(Boolean)[0];
  return seg === 'es' || seg === 'ru' ? seg : 'en';
}

export function translate(locale: Locale, key: string, values?: Record<string, string | number>): string {
  const s = DICTS[locale][key] ?? key;
  // Dev only: collect keys that have no translation, for checking a page.
  if (process.env.NODE_ENV !== 'production' && locale !== 'en' && !(key in DICTS[locale]) && typeof window !== 'undefined') {
    const w = window as unknown as { __i18nMissing?: Set<string> };
    (w.__i18nMissing ||= new Set()).add(key);
  }
  return values ? s.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m)) : s;
}

export function useT() {
  const locale = useLocale();
  return useCallback((key: string, values?: Record<string, string | number>) => translate(locale, key, values), [locale]);
}

const TOKEN = /<(\d+)>([\s\S]*?)<\/\1>|<(\d+)\s*\/>|\{(\d+)\}/g;

export function Trans({ k, c = [], v = [] }: { k: string; c?: React.ReactElement[]; v?: React.ReactNode[] }) {
  const locale = useLocale();
  const s = translate(locale, k);
  const out: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const key = `${m.index}`;
    if (m[1] !== undefined) {
      const el = c[Number(m[1])];
      out.push(el ? React.cloneElement(el, { key }, m[2]) : m[2]);
    } else if (m[3] !== undefined) {
      const el = c[Number(m[3])];
      if (el) out.push(React.cloneElement(el, { key }));
    } else {
      out.push(<React.Fragment key={key}>{v[Number(m[4])]}</React.Fragment>);
    }
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return <>{out}</>;
}

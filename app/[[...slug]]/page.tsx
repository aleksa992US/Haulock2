import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import Haulock from '@/components/Haulock';
import { BLOG_POSTS } from '@/lib/blog-posts';

// The whole site renders client-side inside <Haulock/>, but crawlers read the
// server HTML. Without per-route metadata every URL carried the homepage's
// title and a canonical of "/", so search engines treated blog posts and
// /pricing as copies of the homepage.
const PAGES: Record<string, { title: string; description: string }> = {
  pricing: {
    title: 'Pricing',
    description: 'Haulock plans for carriers, brokers and fleets: free lookups to start, unlimited broker and carrier checks, rate con and PDF tamper checks on paid plans.',
  },
  blog: {
    title: 'Freight Fraud Blog',
    description: 'Weekly freight fraud breakdowns: identity theft, double brokering, rate confirmation scams, and how carriers and brokers can protect themselves.',
  },
  about: {
    title: 'About Haulock',
    description: 'Haulock verifies freight brokers and carriers using live FMCSA data, AI rate-con analysis, and a 15-source web-reputation scan.',
  },
  signup: { title: 'Create your account', description: 'Start free: verify any broker or carrier against FMCSA records, the web and Google Business in seconds.' },
  login: { title: 'Log in', description: 'Log in to Haulock.' },
  terms: { title: 'Terms of Service', description: 'Haulock terms of service.' },
  privacy: { title: 'Privacy Policy', description: 'How Haulock handles your data.' },
  'pdf-forensics': {
    title: 'PDF forensics: check if your rate con was edited',
    description: 'Upload a rate con PDF and see in seconds if it was edited, what changed and where. Try it free, then $2.99 a check with a broker lookup. No subscription.',
  },
  affiliate: { title: 'Affiliate partners', description: 'Become a Haulock affiliate partner and earn recurring commission for every subscription you refer.' },
};

// Translated copies of some pages (the client side is LOCALIZED_ROUTES in
// components/Haulock.tsx). Each copy names its siblings as language alternates.
const HOME_LANGS = { en: '/', ru: '/ru', 'x-default': '/' };
const PDF_LANGS = { en: '/pdf-forensics', es: '/es/pdf-forensics', ru: '/ru/pdf-forensics', 'x-default': '/pdf-forensics' };
const TRANSLATED: Record<string, { title: string; description: string; og: string; langs: Record<string, string> }> = {
  '/ru': {
    title: 'Haulock: проверка брокеров и перевозчиков до того, как взять груз',
    description: 'Проверяйте любого брокера или перевозчика по живым данным FMCSA, узнавайте, редактировали ли ваш рейт кон, и рассчитывайте каждый рейс. Регистрация бесплатно, без карты.',
    og: 'ru_RU',
    langs: HOME_LANGS,
  },
  '/es/pdf-forensics': {
    title: 'Análisis forense de PDF: ¿editaron tu rate con? · Haulock',
    description: 'Sube la rate con en PDF y en segundos ve si fue editada, qué cambió y dónde. Pruébalo gratis, luego $2.99 por revisión con consulta de bróker incluida. Sin suscripción.',
    og: 'es_ES',
    langs: PDF_LANGS,
  },
  '/ru/pdf-forensics': {
    title: 'Экспертиза PDF: не редактировали ли ваш рейт кон? · Haulock',
    description: 'Загрузите рейт кон в PDF и за секунды узнайте, правили ли его, что изменили и где. Первая проверка бесплатно, далее $2.99 с проверкой брокера. Без подписки.',
    og: 'ru_RU',
    langs: PDF_LANGS,
  },
};

export function generateMetadata({ params }: { params: { slug?: string[] } }): Metadata {
  const slug = params.slug || [];
  const path = `/${slug.join('/')}`;
  if (slug[0] === 'blog' && slug[1]) {
    const post = BLOG_POSTS.find((p) => p.slug === slug[1]);
    if (post) {
      return {
        title: { absolute: `${post.title} · Haulock Blog` },
        description: post.description,
        alternates: { canonical: path },
        openGraph: { type: 'article', url: path, title: post.title, description: post.description, publishedTime: post.publishedAt },
      };
    }
  }
  if (slug.length === 0) {
    return { alternates: { canonical: '/', languages: HOME_LANGS } };
  }
  const loc = TRANSLATED[path];
  if (loc) {
    return {
      title: { absolute: loc.title },
      description: loc.description,
      alternates: { canonical: path, languages: loc.langs },
      openGraph: { url: path, title: loc.title, description: loc.description, locale: loc.og },
    };
  }
  const page = slug.length === 1 ? PAGES[slug[0]] : undefined;
  if (page) {
    return {
      title: page.title,
      description: page.description,
      alternates: { canonical: path, ...(path === '/pdf-forensics' ? { languages: PDF_LANGS } : {}) },
      openGraph: { url: path, title: `${page.title} · Haulock`, description: page.description },
    };
  }
  return { alternates: { canonical: path } };
}

export default function Page({ params }: { params: { slug?: string[] } }) {
  // The home page has no Spanish version; /es on its own goes to the English one.
  if ((params.slug || []).join('/') === 'es') redirect('/');
  return <Haulock />;
}

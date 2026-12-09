import type { Metadata } from 'next';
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

// /es and /ru are translated copies of the landing page. Each one names the
// other two (and the English "/") as language alternates.
const LANG_ALTERNATES = { en: '/', es: '/es', ru: '/ru', 'x-default': '/' };
const LOCALE_PAGES: Record<string, { title: string; description: string; og: string }> = {
  es: {
    title: 'Haulock: verifica brókers y transportistas antes de aceptar una carga',
    description: 'Verifica cualquier bróker o transportista con datos en vivo de la FMCSA, revisa si tu rate con fue editada y planifica cada carga. Regístrate gratis, sin tarjeta de crédito.',
    og: 'es_ES',
  },
  ru: {
    title: 'Haulock: проверка брокеров и перевозчиков до того, как взять груз',
    description: 'Проверяй любого брокера или перевозчика по живым данным FMCSA, узнавай, редактировали ли твой rate con, и планируй каждый груз. Регистрация бесплатно, без карты.',
    og: 'ru_RU',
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
    return { alternates: { canonical: '/', languages: LANG_ALTERNATES } };
  }
  const loc = slug.length === 1 ? LOCALE_PAGES[slug[0]] : undefined;
  if (loc) {
    return {
      title: { absolute: loc.title },
      description: loc.description,
      alternates: { canonical: path, languages: LANG_ALTERNATES },
      openGraph: { url: path, title: loc.title, description: loc.description, locale: loc.og },
    };
  }
  const page = slug.length === 1 ? PAGES[slug[0]] : undefined;
  if (page) {
    return {
      title: page.title,
      description: page.description,
      alternates: { canonical: path },
      openGraph: { url: path, title: `${page.title} · Haulock`, description: page.description },
    };
  }
  return { alternates: { canonical: path } };
}

export default function Page() {
  return <Haulock />;
}

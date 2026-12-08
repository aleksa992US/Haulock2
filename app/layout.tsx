import type { Metadata, Viewport } from 'next';
import Script from 'next/script';
import './globals.css';
import MetaPixelRouteTracker from '@/components/MetaPixel';
import { metaPixelSnippet } from '@/lib/meta-pixel';

// Google Analytics measurement ID. Default is the live GA4 stream so the
// site reports analytics without requiring an env var, but you can
// override per-environment by setting NEXT_PUBLIC_GA_ID — set it to an
// empty string in dev/staging to disable tracking entirely.
const GA_ID = process.env.NEXT_PUBLIC_GA_ID ?? 'G-3CEQEXTJZW';

// Meta (Facebook) Pixel ID. Set NEXT_PUBLIC_META_PIXEL_ID to an empty
// string to turn it off in an environment.
const META_PIXEL_ID = process.env.NEXT_PUBLIC_META_PIXEL_ID ?? '1639348094172044';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://haulock.com';

const TITLE = 'Haulock: Verify any broker or carrier. Stop freight fraud.';
const DESCRIPTION =
  'Haulock verifies freight brokers and carriers in seconds using official data from the Federal Motor Carrier Safety Administration (FMCSA). Cross-checks FMCSA SAFER, the officer names on the FMCSA filing, company website, social profiles, Google Business address, and domain records, and checks rate con PDFs for edits, to catch double-brokers, ghost MCs, and spoofed identities before you hook the trailer or hand off the load.';
const SHORT_DESC = 'Official FMCSA data plus website, social, and domain checks. Verify any broker or carrier before you book.';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: TITLE,
    template: '%s · Haulock',
  },
  description: DESCRIPTION,
  applicationName: 'Haulock',
  generator: 'Next.js',
  keywords: [
    'freight fraud',
    'freight fraud protection',
    'broker verification',
    'carrier verification',
    'double brokering',
    'double-broker detection',
    'MC number lookup',
    'DOT number lookup',
    'FMCSA lookup',
    'FMCSA SAFER',
    'Federal Motor Carrier Safety Administration',
    'official FMCSA data',
    'carrier safety rating',
    'rate confirmation scam',
    'rate con fraud',
    'trucking fraud',
    'ghost MC',
    'identity fraud trucking',
    'freight broker vetting',
    'carrier vetting',
    'broker risk score',
    'freight industry fraud',
    'logistics fraud',
  ],
  authors: [{ name: 'Haulock' }],
  creator: 'Haulock',
  publisher: 'Haulock',
  category: 'business',
  alternates: {
    canonical: '/',
  },
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: SITE_URL,
    siteName: 'Haulock',
    title: TITLE,
    description: DESCRIPTION,
    // Absolute URL for the OG image. Next.js auto-generates the file from
    // `app/opengraph-image.tsx` and wires `og:image` automatically, but
    // some platforms (WhatsApp, iMessage, LinkedIn) cache aggressively and
    // prefer absolute URLs explicitly listed here. 1200×630 is the size
    // every platform supports.
    images: [
      {
        url: `${SITE_URL}/opengraph-image`,
        width: 1200,
        height: 630,
        alt: 'Haulock — Verify any freight broker or carrier in seconds',
        type: 'image/png',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: SHORT_DESC,
    creator: '@haulock',
    site: '@haulock',
    images: [`${SITE_URL}/twitter-image`],
  },
  robots: {
    index: true,
    follow: true,
    nocache: false,
    googleBot: {
      index: true,
      follow: true,
      noimageindex: false,
      'max-image-preview': 'large',
      'max-snippet': -1,
      'max-video-preview': -1,
    },
  },
  icons: {
    icon: [
      { url: '/favicon.png', type: 'image/png' },
    ],
    shortcut: '/favicon.png',
    apple: '/favicon.png',
  },
  formatDetection: {
    email: false,
    telephone: false,
    address: false,
  },
  referrer: 'strict-origin-when-cross-origin',
};

export const viewport: Viewport = {
  themeColor: '#0B1E3F',
  // The site is designed light only. Without this, phones in dark mode and
  // in-app browsers (Facebook, Instagram) darken it on their own and the
  // navy text ends up on a dark background.
  colorScheme: 'only light',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
};

const jsonLd = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${SITE_URL}#organization`,
      name: 'Haulock',
      url: SITE_URL,
      logo: {
        '@type': 'ImageObject',
        url: `${SITE_URL}/haulock-logo.png`,
        width: 1254,
        height: 288,
      },
      description:
        'Freight fraud protection for carriers and brokers. Verify any MC or DOT in seconds using official data from the Federal Motor Carrier Safety Administration (FMCSA).',
      sameAs: [],
    },
    {
      '@type': 'WebSite',
      '@id': `${SITE_URL}#website`,
      url: SITE_URL,
      name: 'Haulock',
      description: DESCRIPTION,
      publisher: { '@id': `${SITE_URL}#organization` },
      inLanguage: 'en-US',
    },
    {
      '@type': 'SoftwareApplication',
      name: 'Haulock',
      description: DESCRIPTION,
      url: SITE_URL,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'USD',
        description: 'Try 1 broker/carrier lookup, 1 PDF forensics check and 1 load plan free. Then $2.99 a PDF forensics check with a lookup, or $4.99 a full load with a lookup, PDF forensics check, full rate con check and load plan. No subscription.',
      },
      audience: [
        { '@type': 'Audience', audienceType: 'Freight Carriers' },
        { '@type': 'Audience', audienceType: 'Freight Brokers' },
        { '@type': 'Audience', audienceType: 'Owner-operators' },
        { '@type': 'Audience', audienceType: 'Dispatchers' },
      ],
      featureList: [
        'FMCSA SAFER verification',
        'L&I authority status',
        'MCS-150 filings: company officer names, phone, email, and last update',
        'Insurance filings',
        'Every roadside inspection and crash from the last 24 months, with violations and out-of-service results',
        'FMCSA authority, insurance, and identity-change history',
        'Company website detection',
        'Domain WHOIS and age check',
        'DNS (MX/SPF) verification',
        'Google Safe Browsing check',
        'Google Business address match',
        'Social profile discovery (Facebook, LinkedIn, Twitter/X, Instagram, YouTube, TikTok)',
        'Disposable email detection',
        'Rate confirmation PDF analysis',
        'PDF forensics: saved versions compared page by page, white-out boxes, typed-on-top and hidden text',
        'Web reputation scan across 50+ trusted news outlets',
        'Load planner: truck routes, empty miles, drive time with required breaks, regional diesel prices and profit per load',
        'Daily FMCSA monitoring of your own company record with email alerts, including new inspections and crashes',
      ],
    },
    {
      '@type': 'Service',
      name: 'Freight broker and carrier verification',
      provider: { '@id': `${SITE_URL}#organization` },
      areaServed: { '@type': 'Country', name: 'United States' },
      description:
        'Real-time verification of freight brokers and motor carriers using official data from the Federal Motor Carrier Safety Administration (FMCSA), website checks, social footprint analysis, Google Business address matching, and web-reputation scanning across trusted news outlets.',
      serviceType: 'Fraud protection',
      isBasedOn: {
        '@type': 'GovernmentService',
        name: 'FMCSA Safety and Fitness Electronic Records (SAFER) System',
        provider: {
          '@type': 'GovernmentOrganization',
          name: 'Federal Motor Carrier Safety Administration',
          alternateName: 'FMCSA',
          url: 'https://www.fmcsa.dot.gov',
          parentOrganization: {
            '@type': 'GovernmentOrganization',
            name: 'U.S. Department of Transportation',
            url: 'https://www.transportation.gov',
          },
        },
      },
    },
    {
      '@type': 'FAQPage',
      mainEntity: [
        {
          '@type': 'Question',
          name: 'Where does Haulock get its data?',
          acceptedAnswer: {
            '@type': 'Answer',
            text:
              'FMCSA for authority, insurance, and safety history, plus FMCSA’s Company Census for the officer names and contact details on the MCS-150 filing. WHOIS and DNS for domain age and email infrastructure. Google Places for address verification. Public social networks for company footprint. Plus an archive of historical FMCSA snapshots.',
          },
        },
        {
          '@type': 'Question',
          name: 'How is this different from Carrier411 or DAT CarrierWatch?',
          acceptedAnswer: {
            '@type': 'Answer',
            text:
              'Most tools vet in one direction: brokers checking carriers. Haulock works both ways. Carriers verify brokers, brokers verify carriers, and either side can verify shippers. We also catch things those tools do not, like lookalike domains, chameleon-network shared phone numbers, AI-driven rate confirmation analysis, and identity-history snapshots that show when a carrier quietly changed their address or phone.',
          },
        },
        {
          '@type': 'Question',
          name: 'How does PDF forensics work?',
          acceptedAnswer: {
            '@type': 'Answer',
            text:
              'We open the PDF itself, not just its metadata. When a PDF is edited and saved, the earlier version often stays inside the file, so we rebuild every saved version and compare them page by page, showing the exact text that changed (before → after). We also look for white-out boxes drawn over text with new text on top, text boxes typed on top of the page, invisible text, changes made after a digital signature, Acrobat “Edit Text” markers, the same font embedded twice, online editors like iLovePDF, Sejda, or Smallpdf, impossible dates, stripped metadata, and JavaScript. Changed spots are highlighted on a preview of your PDF. We also tell you what’s normal, like filled-in form fields, signatures, the text layer on a scan, or a re-save that changed nothing, so an honest document isn’t flagged. No AI and no broker lookup: the file itself is checked, and it isn’t stored. Try 1 PDF forensics check free, then $2.99 each with a broker lookup included. Paid plans: unlimited.',
          },
        },
      ],
    },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&family=Instrument+Serif:ital@0;1&family=JetBrains+Mono:wght@400;500;600&display=swap"
          rel="stylesheet"
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        {/* Google Analytics 4. We use Next.js' Script component with
            strategy="afterInteractive" so the loader doesn't block first
            paint, and so it works correctly with App Router streaming.
            Skipped entirely when NEXT_PUBLIC_GA_ID is unset (e.g. local
            dev) so you don't pollute the prod stream with localhost
            pageviews. */}
        {GA_ID && (
          <>
            <Script
              src={`https://www.googletagmanager.com/gtag/js?id=${GA_ID}`}
              strategy="afterInteractive"
            />
            <Script id="ga-init" strategy="afterInteractive">{`
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', '${GA_ID}');
            `}</Script>
          </>
        )}
        {/* Meta Pixel base code, in the page HTML like Meta's snippet so
            Meta's tools and the Pixel Helper find it. */}
        {META_PIXEL_ID && (
          <script id="meta-pixel" dangerouslySetInnerHTML={{ __html: metaPixelSnippet(META_PIXEL_ID) }} />
        )}
      </head>
      <body suppressHydrationWarning>
        {children}
        {META_PIXEL_ID && <MetaPixelRouteTracker />}
      </body>
    </html>
  );
}

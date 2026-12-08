'use client';

// Meta (Facebook) Pixel. The base code fires one PageView on load. The site
// is a single-page app (URLs change with history.pushState), so we fire a
// PageView ourselves on every later URL change.
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import Script from 'next/script';

export default function MetaPixel({ id }: { id: string }) {
  const pathname = usePathname();
  const first = useRef(true);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    try { (window as any).fbq?.('track', 'PageView'); } catch { /* never throws */ }
  }, [pathname]);

  // No <noscript> image: the site needs JavaScript to work, and React
  // can load that image even with JavaScript on, counting a PageView twice.
  return (
    <>
      <Script id="meta-pixel" strategy="afterInteractive">{`
        !function(f,b,e,v,n,t,s)
        {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
        n.callMethod.apply(n,arguments):n.queue.push(arguments)};
        if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
        n.queue=[];t=b.createElement(e);t.async=!0;
        t.src=v;s=b.getElementsByTagName(e)[0];
        s.parentNode.insertBefore(t,s)}(window, document,'script',
        'https://connect.facebook.net/en_US/fbevents.js');
        fbq('init', '${id}');
        fbq('track', 'PageView');
      `}</Script>
    </>
  );
}

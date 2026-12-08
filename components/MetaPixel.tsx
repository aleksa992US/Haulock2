'use client';

// Meta (Facebook) Pixel route tracking. The base code is in the <head>
// (app/layout.tsx, lib/meta-pixel.ts) so it's in the page HTML and fires
// PageView on load, exactly as Meta's snippet does. The site is a
// single-page app (URLs change with history.pushState), so this fires a
// PageView on every later URL change.
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';

export default function MetaPixelRouteTracker() {
  const pathname = usePathname();
  const first = useRef(true);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    try { (window as any).fbq?.('track', 'PageView'); } catch { /* never throws */ }
  }, [pathname]);

  return null;
}

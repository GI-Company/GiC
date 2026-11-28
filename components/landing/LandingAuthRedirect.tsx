'use client';

import { useEffect } from 'react';

const legacySections: Record<string, string> = {
  '#the-problem': '/technology#the-problem',
  '#the-stack': '/technology#the-stack',
  '#intent-models': '/models#intent-models',
  '#bitvision': '/bitvision#bitvision',
  '#plmh': '/infrastructure#plmh',
  '#plmn': '/infrastructure#plmn',
  '#research-engine': '/technology#research-engine',
  '#principles': '/company#principles',
  '#company': '/company#company',
  '#vision': '/company#vision',
  '#plans': '/pricing#plans',
  '#pricing': '/pricing#plans',
  '#fund-research': '/pricing#fund-research',
  '#apparel': '/shop#apparel',
  '#contact': '/contact#contact',
};

export default function LandingAuthRedirect() {
  useEffect(() => {
    const hash = window.location.hash;
    // Supabase may fall back to the Site URL if a requested redirect is not allowlisted.
    // Forward OAuth successes and errors to the sign-in screen before handling old anchors.
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const query = new URLSearchParams(window.location.search);
    const oauthError = params.has('error_code') || query.has('error_code') ||
      (params.has('error') && params.has('error_description')) ||
      (query.has('error') && query.has('error_description'));
    if (oauthError || (params.has('access_token') && params.has('refresh_token'))) {
      window.location.replace('/intent' + window.location.search + hash);
      return;
    }

    if (!hash) return;
    const destination = legacySections[hash.toLowerCase()];
    if (destination) window.location.replace(destination);
  }, []);

  return null;
}

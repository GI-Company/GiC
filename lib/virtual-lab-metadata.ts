import type { Metadata } from 'next';

type LabPage = {
  title: string;
  description: string;
  alternates: { canonical: string };
  robots?: Metadata['robots'];
};

export function labMetadata(page: LabPage): Metadata {
  const { title, description, alternates } = page;
  const image = '/opengraph-image';
  return {
    ...page,
    openGraph: {
      type: 'website',
      siteName: 'Global Intent Company',
      url: alternates.canonical,
      title,
      description,
      images: [{ url: image, width: 1200, height: 630, alt: 'Global Intent Company' }],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}

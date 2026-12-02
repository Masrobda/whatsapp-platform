// dashboard/app/socadel/[slug]/page.tsx
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import ZoomableImage from '../../components/ZoomableImage';

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  return {
    title: `Socad'el — Info`,
    description: `Consultez les informations associées à ${slug}`,
    robots: { index: false, follow: false },
  };
}

export default async function SocadelInfoPage({ params }: Props) {
  const { slug } = await params;

  if (!slug || slug.length > 100 || !/^[\w\-\.]+$/.test(slug)) {
    notFound();
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 flex flex-col items-center justify-start pt-6 pb-10 px-4">
      <div className="w-full max-w-lg">
        <ZoomableImage src="/nxtsocinfo.jpg" alt="Information Socad'el" />

        <p className="mt-4 text-center text-xs text-slate-400 tracking-wide">
          Réf.&nbsp;: <span className="font-mono text-slate-300">{slug}</span>
        </p>

        <p className="mt-2 text-center text-xs text-slate-500">
          Pincez à deux doigts, double-tapez ou utilisez les boutons pour zoomer.
        </p>

        <div className="mt-6 text-center">
          <a
            href="/nxtsocinfo.jpg"
            download="nxtsocinfo.jpg"
            className="inline-block px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold"
          >
            Télécharger l'image
          </a>
        </div>
      </div>
    </div>
  );
}

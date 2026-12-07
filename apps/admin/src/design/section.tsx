import type { ReactNode } from 'react';

/** One gallery section. The ids follow the design boards (A-A01a to A-A01f). */
export const GallerySection = ({
  id,
  screen,
  title,
  children,
}: {
  id: string;
  screen: string;
  title: string;
  children: ReactNode;
}) => (
  <section
    id={id}
    aria-labelledby={`${id}-title`}
    data-screen={screen}
    data-testid={`design.${screen.toLowerCase()}`}
    className="scroll-mt-4 border-t border-border-strong pt-6"
  >
    <h2 id={`${id}-title`} className="text-h2">
      {title}
    </h2>
    <div className="mt-6 flex flex-col gap-8">{children}</div>
  </section>
);

export const Specimen = ({ title, children }: { title: string; children: ReactNode }) => (
  <div>
    <h3 className="text-label text-fg-2 uppercase">{title}</h3>
    <div className="mt-3">{children}</div>
  </div>
);

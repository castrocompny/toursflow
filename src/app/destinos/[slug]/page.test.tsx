import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Destination, TourWithRelations } from '@/types';

// Regressão do 500 (DYNAMIC_SERVER_USAGE) em /destinos/[slug]: `listTours()`
// busca o catálogo com fetch no-store. Com `generateStaticParams`, a rota era
// SSG e um destino que não existia no build quebrava ao ser gerado sob demanda.
// O efeito HTTP (500 -> 200) só aparece num build; aqui ficam travados o
// contrato da rota (dinâmica) e o comportamento da página (destino novo
// renderiza, inexistente vira 404).

const repository = vi.hoisted(() => ({
  getDestination: vi.fn(),
  listDestinations: vi.fn(),
  listTours: vi.fn(),
}));

vi.mock('@/data/repository', () => repository);
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element -- stub de teste do next/image
  default: ({ alt }: { alt: string }) => <img alt={alt} />,
}));
// Client components (useRouter etc.) fora do App Router: só o que a página repassa importa aqui.
vi.mock('@/components/search/SearchBar', () => ({
  SearchBar: ({ defaultDestination }: { defaultDestination?: string }) => (
    <div data-search-default={defaultDestination} />
  ),
}));
vi.mock('@/components/tours/TourGrid', () => ({
  TourGrid: ({ tours }: { tours: TourWithRelations[] }) => (
    <ul>
      {tours.map((tour) => (
        <li key={tour.slug}>{tour.name}</li>
      ))}
    </ul>
  ),
}));

import * as pageModule from './page';

const newDestination: Destination = {
  id: 'lab-destino',
  slug: 'lab-destino',
  name: 'Lab Destino',
  state: 'RJ',
  tagline: 'Destino criado depois do build',
  description: 'Descrição do destino novo.',
  image: '/img/mock/destinations/generic.svg',
  highlights: [],
};

const tourFromApi = { slug: 'lab-passeio-navegador', name: 'LAB Passeio Navegador' } as TourWithRelations;

/** Texto visível, sem marcações do React e sem tags. */
function visibleText(html: string) {
  return html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

function render(slug: string) {
  return pageModule.default({ params: Promise.resolve({ slug }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  repository.listDestinations.mockResolvedValue([newDestination]);
  repository.getDestination.mockImplementation(async (slug: string) =>
    slug === newDestination.slug ? newDestination : null,
  );
  repository.listTours.mockResolvedValue({ tours: [tourFromApi], page: 1, limit: 100, total: 1, totalPages: 1 });
});

describe('/destinos/[slug]', () => {
  it('é dinâmica: não pré-gera destinos no build (catálogo vem de fetch no-store)', () => {
    expect(pageModule.dynamic).toBe('force-dynamic');
    expect('generateStaticParams' in pageModule).toBe(false);
  });

  it('destino que só existe depois do build mostra o passeio vindo da fonte de dados', async () => {
    const text = visibleText(renderToStaticMarkup(await render('lab-destino')));

    expect(repository.listTours).toHaveBeenCalledWith({ destination: 'lab-destino', limit: 100 });
    expect(text).toContain('Passeios de barco em Lab Destino');
    expect(text).toContain('LAB Passeio Navegador');
    expect(text).toContain('1 passeio disponível em Lab Destino');
  });

  it('destino inexistente continua 404 (notFound), sem consultar o catálogo', async () => {
    await expect(render('destino-inexistente-xyz')).rejects.toMatchObject({
      digest: expect.stringContaining('404'),
    });
    expect(repository.listTours).not.toHaveBeenCalled();
  });
});

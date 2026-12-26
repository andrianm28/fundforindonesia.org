import { render, screen, within } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { TrustPoints } from './TrustPoints';

describe('TrustPoints', () => {
  it('states the three trust elements of the homepage (PRD section 1) and leads to the figures behind them', () => {
    render(<TrustPoints />);

    const region = screen.getByRole('region', { name: 'Alasan percaya' });
    expect(within(region).getAllByRole('listitem').map((li) => within(li).getByText(/^(Program|Pelaporan|Dampak) /).textContent)).toEqual([
      'Program terverifikasi',
      'Pelaporan transparan',
      'Dampak terukur',
    ]);
    expect(within(region).getByRole('link', { name: 'Lihat Impact & Transparansi' })).toHaveAttribute('href', '/impact');
  });
});

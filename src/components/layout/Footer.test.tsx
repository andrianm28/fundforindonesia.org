import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach } from 'vitest';
import { Footer } from './Footer';

afterEach(cleanup);

describe('Footer', () => {
  it('shows the current year in the copyright line, not a fixed one', () => {
    render(<Footer />);
    expect(screen.getByText(new RegExp(`© ${new Date().getFullYear()} Fund for Indonesia`))).toBeDefined();
  });
});

describe('Footer support menu', () => {
  it('links Volunteer to the Volunteer Trip catalog (PRD section 3)', () => {
    render(<Footer />);

    expect(screen.getByRole('link', { name: 'Volunteer' })).toHaveAttribute('href', '/volunteer-trip');
  });

  it('links Stories and Mitra (PRD section 3)', () => {
    render(<Footer />);

    expect(screen.getByRole('link', { name: 'Stories' })).toHaveAttribute('href', '/stories');
    expect(screen.getByRole('link', { name: 'Mitra' })).toHaveAttribute('href', '/mitra');
  });
});

describe('Footer on a phone', () => {
  // The support menu (Volunteer, FAQ, Kontak, legal pages) lives only here: a
  // footer hidden below lg left a phone visitor no way to reach any of it.
  it('is not hidden below the desktop breakpoint', () => {
    render(<Footer />);

    expect(screen.getByRole('contentinfo')).not.toHaveClass('hidden');
  });
});

describe('Footer zakat link (ADR 0028)', () => {
  it('has no zakat link by default: the module is off', () => {
    render(<Footer />);
    expect(screen.queryByRole('link', { name: 'Zakat' })).toBeNull();
  });

  it('links Zakat to /zakat only when the module is switched on', () => {
    render(<Footer zakatOpen />);
    expect(screen.getByRole('link', { name: 'Zakat' })).toHaveAttribute('href', '/zakat');
  });
});

describe('Footer public settings', () => {
  it('shows the Admin-set text and only the social links that are set', () => {
    render(
      <Footer
        footer={{ about: 'Teks dari Admin.' }}
        social={{ instagram: 'https://instagram.com/akun', twitter: '', facebook: '' }}
      />,
    );

    expect(screen.getByText('Teks dari Admin.')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Instagram' })).toHaveAttribute('href', 'https://instagram.com/akun');
    expect(screen.queryByRole('link', { name: 'Twitter' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Facebook' })).toBeNull();
  });
});

describe('Footer module links', () => {
  it('links the CSR portfolio, Wakaf and Hibah', () => {
    render(<Footer />);

    expect(screen.getByRole('link', { name: 'Portofolio CSR' })).toHaveAttribute('href', '/program');
    expect(screen.getByRole('link', { name: 'Wakaf' })).toHaveAttribute('href', '/wakaf');
    expect(screen.getByRole('link', { name: 'Hibah' })).toHaveAttribute('href', '/hibah');
  });
});

describe('Footer operator', () => {
  it('shows the copyright line without naming an operating company', () => {
    render(<Footer />);
    expect(screen.getByText(/© \d{4} Fund for Indonesia\. Semua hak dilindungi undang-undang\./)).toBeDefined();
    expect(document.body.textContent).not.toMatch(/dioperasikan|Jaya Korpora/);
    expect(document.body.textContent).not.toMatch(/jutaan|terpercaya/);
  });
});

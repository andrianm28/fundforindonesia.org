import { dialTarget } from '@/lib/site-settings';

/** An email to the team with its subject (and body) already written. */
export function mailtoLink(email: string, subject: string, body?: string): string {
  return `mailto:${email}?subject=${encodeURIComponent(subject)}${body ? `&body=${encodeURIComponent(body)}` : ''}`;
}

/**
 * A conversation with the team at the contact details an Admin set: WhatsApp
 * with the message ready, or an email when no WhatsApp number is set.
 */
export function conversationLink(contact: { email: string; whatsapp: string }, subject: string, text: string): string {
  return contact.whatsapp !== ''
    ? `https://wa.me/${dialTarget(contact.whatsapp)}?text=${encodeURIComponent(text)}`
    : mailtoLink(contact.email, subject, text);
}

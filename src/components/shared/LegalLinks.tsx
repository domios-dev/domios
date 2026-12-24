import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { siteLinks } from "../../../shared/siteLinks";
import { nativeBridge } from "../../lib/nativeBridge";
import { AboutLink } from "../Settings/shared";
import type { DropdownMenuItem } from "./DropdownMenu";
import { msg, t } from "../../i18n";

export const LEGAL_DOCUMENTS = {
  terms: { title: msg("Terms of Service"), short: msg("Terms"), url: siteLinks.terms },
  privacy: { title: msg("Privacy Policy"), short: msg("Privacy"), url: siteLinks.privacy },
  license: { title: msg("License"), short: msg("License"), url: siteLinks.license },
  refunds: { title: msg("Refund policy"), short: msg("14-day money-back guarantee"), url: `${siteLinks.terms}#refunds` },
} as const;
export type LegalDocument = keyof typeof LEGAL_DOCUMENTS;

const openLegal = (url: string) => { void nativeBridge.openUrl(url); };

export function LegalLink({ document }: { document: LegalDocument }) {
  const { title, url } = LEGAL_DOCUMENTS[document];
  return <AboutLink href={url} label={t(title)} Icon={ExternalLink} onOpen={openLegal} />;
}

/** A link that sits inside a sentence of fine print. */
export function InlineLegalLink({ document, children }: { document: LegalDocument; children?: ReactNode }) {
  const { short, url } = LEGAL_DOCUMENTS[document];
  return <a href={url} target="_blank" rel="noopener noreferrer"
    onClick={event => { event.preventDefault(); openLegal(url); }}
    className="text-[var(--ct-fg)] underline decoration-[color:var(--ct-border)] underline-offset-2 transition-colors hover:text-[var(--ct-accent)] hover:decoration-current focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]">
    {children ?? t(short)}
  </a>;
}

export function legalMenuItems(documents: readonly LegalDocument[]): DropdownMenuItem[] {
  return documents.map(document => ({ label: t(LEGAL_DOCUMENTS[document].title), onClick: () => openLegal(LEGAL_DOCUMENTS[document].url) }));
}

/** Disclosed before purchase: the refund window from the Terms and automatic renewal. */
export function SubscriptionTermsNotice() {
  return <p className="m-0 text-xs text-[var(--ct-muted-fg)]">
    <InlineLegalLink document="refunds" />{" · "}<span>Renews automatically, cancel anytime</span>{" · "}<InlineLegalLink document="terms" />{" · "}<InlineLegalLink document="privacy" />
  </p>;
}

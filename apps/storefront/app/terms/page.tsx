import { LegalPage } from "../components/legal-page";
import { termsText } from "../lib/legal-content";

export const metadata = { title: "服务条款" };

export default function TermsPage() {
  return <LegalPage title="服务条款" text={termsText} />;
}

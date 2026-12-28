import { LegalPage } from "../components/legal-page";
import { privacyText } from "../lib/legal-content";

export const metadata = { title: "隐私政策" };

export default function PrivacyPage() {
  return <LegalPage title="隐私政策" text={privacyText} />;
}

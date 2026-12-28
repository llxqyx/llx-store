import { LegalPage } from "../components/legal-page";
import { agreementText } from "../lib/legal-content";

export const metadata = { title: "用户协议" };

export default function AgreementPage() {
  return <LegalPage title="用户协议" text={agreementText} />;
}

import type { Metadata } from "next";
import { OperatorConsole } from "./operator-console";

export const metadata: Metadata = {
  title: "Vibe Conversa · Sales Automation OS",
  description: "Opera conversaciones, vendedores IA, comprobantes y flujos de WhatsApp.",
};

export default function Home() {
  return <OperatorConsole />;
}

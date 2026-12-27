import Head from "next/head";
import MainNav from "@/components/MainNav";
import AgentInbox from "@/components/shell/AgentInbox";
import useAgentReviews from "@/hooks/useAgentReviews";

export default function Home() {
  useAgentReviews();
  return (
    <>
      <Head>
        <title>Backyard Hero — Operator Console</title>
        <meta name="description" content="Backyard Hero pyrotechnic firing console" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <link rel="icon" href="/favicon.ico" />
      </Head>
      <MainNav />
      <AgentInbox />
    </>
  );
}

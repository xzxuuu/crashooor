import { RoundReplayPage } from "@/components/RoundReplayPage";

export default async function RoundRoute({ params }: { params: Promise<{ roundId: string }> }) {
  const { roundId } = await params;
  return <RoundReplayPage roundId={roundId} />;
}

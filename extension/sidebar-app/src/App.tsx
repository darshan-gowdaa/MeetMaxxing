import { useState, useEffect, useRef, useCallback } from "react";
import { M3eButton } from "@m3e/react/button";
import { useCopilot } from "./hooks/useCopilot";
import { Header, Footer, ErrorBanner } from "./components/skeleton/Layout";
import { IdleState, EndedState, ExpiredState } from "./components/skeleton/States";
import { LoginPrompt } from "./components/skeleton/LoginPrompt";
import { M3eLoading } from "./components/atoms/M3eLoading";
import { LiveTranscript } from "./components/organisms/LiveTranscript";
import { SuggestionAgent } from "./components/organisms/SuggestionAgent";
import { NextQuestionAgent } from "./components/organisms/NextQuestionAgent";
import { RecapAgent } from "./components/organisms/RecapAgent";
import { ContextAgent } from "./components/organisms/ContextAgent";
import { UpdatePrompt } from "./components/organisms/UpdateDialog";

export default function App() {
  const {
    authToken, authState, backendStarting, meetingId, meetingTitle, isEnded, transcriptLines, suggestions,
    nextQuestions, recap, errorMessage, isProcessing, isEnding, poweredBy, elapsedTime,
    consentGiven, meetingDetected, ccUnavailable, tabAudioActive, tabAudioPending,
    appVersion, isFxBrowser, availableUpdate, checkingUpdate, updateStatusText,
    grantConsent, toggleTabAudio, triggerAction, clearTranscript, clearError, resetMeeting,
    checkForUpdates, dismissUpdate, downloadUpdate,
  } = useCopilot();
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);

  const [activeTab, setActiveTab] = useState<"live" | "transcript" | "rag" | "recap">(() =>
    (localStorage.getItem("meetmaxxing_activeTab") as any) || "live"
  );
  const [pendingQuery, setPendingQuery] = useState("");
  const [lastInsightsCount, setLastInsightsCount] = useState(0);
  const [insightLabelIdx, setInsightLabelIdx] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const getDynamicLabels = () => {
    const provider = (poweredBy || "").toLowerCase();
    let connectingStr = "Connecting to AI...";
    if (provider.startsWith("byok")) connectingStr = `Routing to ${poweredBy}...`;
    else if (provider.includes("groq")) connectingStr = "Connecting to Groq API...";
    else if (provider.includes("openrouter")) connectingStr = "Connecting to OpenRouter...";
    else if (provider.includes("perplexity")) connectingStr = "Connecting to Perplexity...";
    else if (provider.includes("gemini")) connectingStr = "Connecting to Gemini API...";
    else if (poweredBy && !provider.includes("error")) connectingStr = `Connecting to ${poweredBy}...`;
    
    return [
      connectingStr,
      "Analyzing context…",
      "Synthesizing insights…",
      "Crafting answers…",
      "Reading transcript…",
      "Generating insights…",
    ];
  };

  useEffect(() => {
    if (isProcessing) {
      setInsightLabelIdx(0);
      intervalRef.current = setInterval(() => setInsightLabelIdx((p) => (p + 1) % 6), 1100);
    } else {
      if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null; }
    }
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [isProcessing]);

  useEffect(() => { localStorage.setItem("meetmaxxing_activeTab", activeTab); }, [activeTab]);

  const lastTriggerRef = useRef(0);
  const handleRef = useRef(() => {});
  const handleGenerateInsights = useCallback(() => {
    if (isProcessing || isEnding) return;
    if (Date.now() - lastTriggerRef.current < 500) return;
    lastTriggerRef.current = Date.now();
    triggerAction("GENERATE_INSIGHTS");
    setLastInsightsCount(transcriptLines.length);
  }, [isProcessing, isEnding, triggerAction, transcriptLines.length]);
  useEffect(() => { handleRef.current = handleGenerateInsights; }, [handleGenerateInsights]);

  const clearPendingQuery = useCallback(() => setPendingQuery(""), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !isProcessing && !isEnding && meetingId && !isEnded && activeTab === "live")
        handleRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isProcessing, isEnding, meetingId, isEnded, activeTab]);

  const hasNewContext = transcriptLines.length > lastInsightsCount && !isProcessing;

  const GenerateButton = () => (
    <button
      onClick={handleGenerateInsights}
      disabled={isProcessing || isEnding}
      className={`flex items-center justify-center gap-2 w-full bg-primary text-on-primary font-bold py-3 rounded-full shadow hover:shadow-md transition-all duration-300 mt-1 mb-2 relative overflow-hidden group ${isProcessing ? 'opacity-90 cursor-wait' : isEnding ? 'opacity-60 cursor-not-allowed' : ''}`}
    >
      {hasNewContext && !isProcessing && <span className="absolute top-2 right-2 w-2 h-2 bg-risk rounded-full animate-pulse" />}
      {isProcessing ? (
        <span className="flex items-center gap-2">
          <M3eLoading size="xs" className="text-on-primary" />
          <span className="transition-all duration-500 font-medium tracking-wide">{getDynamicLabels()[insightLabelIdx]}</span>
        </span>
      ) : (
        <><i className="ri-sparkling-fill text-[15px] group-hover:animate-pulse" /> Generate AI Insights <span className="text-[9px] opacity-70 ml-1">(Ctrl+Enter)</span></>
      )}
    </button>
  );

  const tabBtn = (tab: typeof activeTab, icon: string, label: string) => (
    <button
      onClick={() => setActiveTab(tab)}
      className={`flex-1 py-1.5 text-[11px] font-bold rounded-full transition-all duration-300 ${activeTab === tab ? "bg-primary-container text-on-primary-container shadow-sm" : "text-text-muted hover:text-text hover:bg-surface-container-high active:opacity-80"}`}
    >
      <i className={`${icon} mr-1`} />{label}
    </button>
  );

  const ColdStartBanner = () => (
    <div className="mx-3 mt-2 mb-1 px-4 py-3 rounded-[24px] bg-surface-container border border-border flex items-center gap-3 shadow-sm">
      <M3eLoading size="xs" className="text-primary shrink-0" />
      <div className="flex flex-col min-w-0">
        <span className="text-[13px] font-bold text-text">Backend is starting up</span>
        <span className="text-[11px] text-text-muted">This can take up to a minute. We'll reconnect automatically.</span>
      </div>
    </div>
  );

  const LoadingState = () => (
    <div className="flex flex-col items-center justify-center flex-1 h-full gap-4 text-text-muted">
      <M3eLoading size="md" className="text-primary" />
      <span className="text-xs font-bold tracking-widest uppercase">Loading</span>
    </div>
  );

  return (
    <>
      <Header
        meetingId={meetingId}
        isEnded={isEnded}
        elapsedTime={elapsedTime}
        triggerAction={triggerAction}
        isEnding={isEnding}
        poweredBy={poweredBy}
        availableUpdate={availableUpdate}
        onOpenUpdate={() => setUpdateDialogOpen(true)}
      />
      <UpdatePrompt
        update={availableUpdate}
        appVersion={appVersion}
        isFxBrowser={isFxBrowser}
        isInMeeting={Boolean(meetingId && !isEnded)}
        onDownload={downloadUpdate}
        onDismiss={dismissUpdate}
        dialogOpen={updateDialogOpen}
        setDialogOpen={setUpdateDialogOpen}
      />
      {backendStarting && ColdStartBanner()}
      {authState === "loading" ? (
        <main className="flex-1 flex flex-col min-h-0">{LoadingState()}</main>
      ) : authState === "expired" ? (
        <main className="flex-1 flex flex-col min-h-0"><ExpiredState /></main>
      ) : !authToken ? (
        <main><LoginPrompt /></main>
      ) : !meetingId ? (
        <main><IdleState poweredBy={poweredBy} consentGiven={consentGiven} meetingDetected={meetingDetected} onGrantConsent={grantConsent} /></main>
      ) : isEnded ? (
        <main><EndedState meetingId={meetingId} meetingTitle={meetingTitle} onReset={resetMeeting} /></main>
      ) : (
        <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div id="active-state" className="state-container flex-1 flex flex-col min-h-0 overflow-hidden px-3 pt-3">
            <div className="flex bg-surface-container p-1.5 rounded-full border border-border shrink-0 sticky top-0 z-10 mb-3 shadow-sm">
              {tabBtn("live", "ri-sparkling-fill", "Copilot")}
              {tabBtn("rag", "ri-robot-2-fill", "Chat")}
              {tabBtn("recap", "ri-article-fill", "Recap")}
              {tabBtn("transcript", "ri-chat-voice-fill", "Feed")}
            </div>
            <ErrorBanner errorMessage={errorMessage} clearError={clearError} />
            <div className={activeTab === "live" ? "flex flex-col gap-2 flex-1 overflow-y-auto custom-scrollbar min-h-0 pr-1 pb-2" : "hidden"}>
              {GenerateButton()}
              <SuggestionAgent suggestions={suggestions} isProcessing={isProcessing} />
              <NextQuestionAgent nextQuestions={nextQuestions} isProcessing={isProcessing} onSendToIntelliAgent={(q) => { setActiveTab("rag"); setPendingQuery(q); }} />
            </div>
            <div className={activeTab === "rag" ? "flex flex-col flex-1 min-h-0" : "hidden"}>
              <ContextAgent meetingId={meetingId} authToken={authToken} pendingQuery={pendingQuery} clearPendingQuery={clearPendingQuery} />
            </div>
            <div className={activeTab === "recap" ? "flex flex-col gap-2 flex-1 overflow-y-auto custom-scrollbar min-h-0 pr-1 pb-2" : "hidden"}>
              {GenerateButton()}
              <RecapAgent recap={recap} isProcessing={isProcessing} />
            </div>
            <div className={activeTab === "transcript" ? "flex flex-col flex-1 min-h-0" : "hidden"}>
              <LiveTranscript
                transcriptLines={transcriptLines}
                onClear={clearTranscript}
                meetingTitle={meetingTitle}
                ccUnavailable={ccUnavailable}
                tabAudioActive={tabAudioActive}
                tabAudioPending={tabAudioPending}
                onToggleTabAudio={toggleTabAudio}
              />
            </div>
          </div>
        </main>
      )}
      <Footer meetingId={meetingId} isEnded={isEnded} poweredBy={poweredBy} />
      <div className="mx-3 mb-2 px-3 py-1 flex items-center justify-between text-[10px] text-text-muted shrink-0">
        <span className="font-mono">{appVersion ? `v${appVersion} · ` : ""}Alt+M toggle</span>
        <M3eButton
          variant="text"
          size="extra-small"
          disabled={checkingUpdate}
          onClick={() => checkForUpdates(true, () => setUpdateDialogOpen(true))}
        >
          {checkingUpdate
            ? "Checking..."
            : availableUpdate
              ? `Update v${availableUpdate.version}`
              : updateStatusText || "Check updates"}
        </M3eButton>
      </div>
    </>
  );
}
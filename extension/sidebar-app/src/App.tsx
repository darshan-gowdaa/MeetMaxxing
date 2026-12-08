import { lazy, Suspense, useState, useEffect, useRef, useCallback } from "react";
import { M3eButton } from "@m3e/react/button";
import { useCopilot } from "./hooks/useCopilot";
import { Header, Footer, ErrorBanner } from "./components/skeleton/Layout";
import { IdleState, EndedState, ExpiredState, MissingKeyPrompt } from "./components/skeleton/States";
import { LoginPrompt } from "./components/skeleton/LoginPrompt";
import { normalizeEngineDisplay } from "./utils/errors";
import { M3eLoading } from "./components/atoms/M3eLoading";
import { SuggestionAgent } from "./components/organisms/SuggestionAgent";
import { NextQuestionAgent } from "./components/organisms/NextQuestionAgent";
import { RecapAgent } from "./components/organisms/RecapAgent";
import { UpdatePrompt } from "./components/organisms/UpdateDialog";

const LiveTranscript = lazy(() => import("./components/organisms/LiveTranscript").then((module) => ({ default: module.LiveTranscript })));
const ContextAgent = lazy(() => import("./components/organisms/ContextAgent").then((module) => ({ default: module.ContextAgent })));

export default function App() {
  const {
    authToken,
    authState,
    userProfile,
    backendStarting,
    meetingId,
    meetingTitle,
    isEnded,
    transcriptLines,
    suggestions,
    nextQuestions,
    recap,
    errorMessage,
    isProcessing,
    isEnding,
    poweredBy,
    engineStatus,
    elapsedTime,
    consentGiven,
    meetingDetected,
    ccUnavailable,
    tabAudioActive,
    tabAudioPending,
    appVersion,
    isFxBrowser,
    availableUpdate,
    latestRelease,
    checkingUpdate,
    updateStatusText,
    grantConsent,
    toggleTabAudio,
    triggerAction,
    clearTranscript,
    enableCaptions,
    clearError,
    resetMeeting,
    checkForUpdates,
    dismissUpdate,
    downloadUpdate,
    openUrl,
    signOut,
    setManualToken,
    refreshAuthSession,
    syncMeetingState,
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
    const { isCustomKey, label } = normalizeEngineDisplay(poweredBy);
    let connectingStr = "Connecting to AI...";
    if (isCustomKey) connectingStr = `Using Custom Key (${label})...`;
    else if (label && !label.toLowerCase().includes("error")) connectingStr = `Connecting to ${label}...`;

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
    } else if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [isProcessing]);

  useEffect(() => {
    localStorage.setItem("meetmaxxing_activeTab", activeTab);
  }, [activeTab]);

  // Keep hasNewContext accurate when transcript is cleared or auto-updates arrive
  useEffect(() => {
    if (transcriptLines.length === 0) {
      setLastInsightsCount(0);
    }
  }, [transcriptLines.length]);

  useEffect(() => {
    if (suggestions.length > 0 || recap || nextQuestions.length > 0) {
      setLastInsightsCount((prev) => Math.max(prev, transcriptLines.length));
    }
  }, [suggestions.length, recap, nextQuestions.length, transcriptLines.length]);

  const lastTriggerRef = useRef(0);
  const handleRef = useRef(() => {});
  const handleGenerateInsights = useCallback(() => {
    if (isProcessing || isEnding) return;
    if (Date.now() - lastTriggerRef.current < 500) return;
    lastTriggerRef.current = Date.now();
    triggerAction("GENERATE_INSIGHTS");
    setLastInsightsCount(transcriptLines.length);
  }, [isProcessing, isEnding, triggerAction, transcriptLines.length]);
  useEffect(() => {
    handleRef.current = handleGenerateInsights;
  }, [handleGenerateInsights]);

  const clearPendingQuery = useCallback(() => setPendingQuery(""), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key === "Enter" &&
        !isProcessing &&
        !isEnding &&
        meetingId &&
        !isEnded &&
        (activeTab === "live" || activeTab === "recap")
      ) {
        handleRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isProcessing, isEnding, meetingId, isEnded, activeTab]);

  const hasNewContext = transcriptLines.length > lastInsightsCount && !isProcessing;

  const GenerateButton = () => (
    <button
      type="button"
      onClick={handleGenerateInsights}
      disabled={isProcessing || isEnding}
      className={`flex items-center justify-center gap-2 w-full px-4 bg-primary text-on-primary font-bold py-3 rounded-full shadow hover:shadow-md transition-all duration-300 mt-1 mb-2 relative overflow-hidden group cursor-pointer ${
        isProcessing ? "opacity-90 cursor-wait" : isEnding ? "opacity-60 cursor-not-allowed" : ""
      }`}
    >
      {hasNewContext && !isProcessing && (
        <span className="absolute top-2 right-2.5 w-2 h-2 bg-risk rounded-full animate-pulse" />
      )}
      {isProcessing ? (
        <span className="flex items-center gap-2 min-w-0">
          <M3eLoading size="xs" className="text-on-primary shrink-0" />
          <span className="truncate font-medium tracking-wide">{getDynamicLabels()[insightLabelIdx]}</span>
        </span>
      ) : (
        <span className="flex items-center gap-1.5 min-w-0 truncate">
          <i className="ri-sparkling-fill text-[15px] group-hover:animate-pulse shrink-0" />
          <span className="truncate">Generate AI Insights</span>
          <span className="text-[9px] opacity-75 shrink-0">(Ctrl+Enter)</span>
        </span>
      )}
    </button>
  );

  const tabBtn = (tab: typeof activeTab, icon: string, label: string) => {
    const selected = activeTab === tab;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        onClick={() => setActiveTab(tab)}
        className={`flex-1 py-1.5 text-[11px] font-bold rounded-full transition-all duration-200 cursor-pointer ${
          selected
            ? "bg-primary-container text-on-primary-container shadow-sm"
            : "text-text-muted hover:text-text hover:bg-surface-container-high active:opacity-80"
        }`}
      >
        <i className={`${icon} mr-1`} />
        {label}
      </button>
    );
  };

  const ColdStartBanner = () => (
    <div className="mx-3 mt-1.5 mb-1 px-3.5 py-2.5 rounded-[20px] bg-surface-container border border-border flex items-center gap-3 shadow-sm shrink-0">
      <M3eLoading size="xs" className="text-primary shrink-0" />
      <div className="flex flex-col min-w-0">
        <span className="text-[12.5px] font-bold text-text">Backend is starting up</span>
        <span className="text-[11px] text-text-muted">This can take up to a minute. Reconnecting automatically.</span>
      </div>
    </div>
  );

  const LoadingState = () => (
    <div className="flex flex-col items-center justify-center flex-1 h-full gap-4 text-text-muted">
      <M3eLoading size="md" className="text-primary" />
      <span className="text-xs font-bold tracking-widest uppercase">Loading</span>
    </div>
  );

  const handleUpdateButtonClick = () => {
    if (availableUpdate) {
      setUpdateDialogOpen(true);
      return;
    }
    checkForUpdates(true, () => setUpdateDialogOpen(true));
  };

  const showLoading = !authToken && authState === "loading";
  const showExpired = !authToken && authState === "expired";

  return (
    <>
      <Header
        authToken={authToken}
        userProfile={userProfile}
        meetingId={meetingId}
        isEnded={isEnded}
        elapsedTime={elapsedTime}
        triggerAction={triggerAction}
        isEnding={isEnding}
        poweredBy={poweredBy}
        engineStatus={engineStatus}
        availableUpdate={availableUpdate}
        onOpenUpdate={() => setUpdateDialogOpen(true)}
        onSignOut={signOut}
        onOpenUrl={openUrl}
      />

      <UpdatePrompt
        update={availableUpdate}
        latestRelease={latestRelease}
        appVersion={appVersion}
        isFxBrowser={isFxBrowser}
        isAuthenticated={Boolean(authToken)}
        isInMeeting={Boolean(meetingId && !isEnded)}
        updateStatusText={updateStatusText}
        onDownload={downloadUpdate}
        onDismiss={dismissUpdate}
        dialogOpen={updateDialogOpen}
        setDialogOpen={setUpdateDialogOpen}
      />

      {backendStarting && ColdStartBanner()}
      {(!meetingId || isEnded) && errorMessage && (
        <div className="mx-3 mt-1.5 shrink-0">
          <ErrorBanner errorMessage={errorMessage} clearError={clearError} openUrl={openUrl} />
        </div>
      )}

      {showLoading ? (
        <main className="flex-1 flex flex-col min-h-0">{LoadingState()}</main>
      ) : showExpired ? (
        <main className="flex-1 flex flex-col min-h-0">
          <ExpiredState
            onOpenUrl={openUrl}
            onRefreshSession={refreshAuthSession}
            onSignOut={signOut}
          />
        </main>
      ) : !authToken ? (
        <main className="flex-1 flex flex-col min-h-0">
          <LoginPrompt
            onOpenUrl={openUrl}
            onRefreshSession={refreshAuthSession}
            onManualToken={setManualToken}
          />
        </main>
      ) : !meetingId ? (
        <main className="flex-1 flex flex-col min-h-0">
          <IdleState
            poweredBy={poweredBy}
            engineStatus={engineStatus}
            consentGiven={consentGiven}
            meetingDetected={meetingDetected}
            userEmail={userProfile?.email}
            onGrantConsent={grantConsent}
            onSyncMeeting={syncMeetingState}
            onOpenUrl={openUrl}
            onSignOut={signOut}
          />
        </main>
      ) : isEnded ? (
        <main className="flex-1 flex flex-col min-h-0">
          <EndedState
            meetingId={meetingId}
            meetingTitle={meetingTitle}
            onReset={resetMeeting}
            onOpenUrl={openUrl}
          />
        </main>
      ) : (
        <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div id="active-state" className="state-container flex-1 flex flex-col min-h-0 overflow-hidden px-3 pt-2">
            <div
              role="tablist"
              aria-label="Copilot sections"
              className="flex bg-surface-container p-1 rounded-full border border-border shrink-0 sticky top-0 z-10 mb-2.5 shadow-sm"
            >
              {tabBtn("live", "ri-sparkling-fill", "Copilot")}
              {tabBtn("rag", "ri-robot-2-fill", "Chat")}
              {tabBtn("recap", "ri-article-fill", "Recap")}
              {tabBtn("transcript", "ri-chat-voice-fill", "Feed")}
            </div>
            {engineStatus?.missingByokKey && <MissingKeyPrompt compact onOpenUrl={openUrl} />}
            <ErrorBanner errorMessage={errorMessage} clearError={clearError} openUrl={openUrl} />
            <div
              className={
                activeTab === "live"
                  ? "flex flex-col gap-2 flex-1 overflow-y-auto custom-scrollbar min-h-0 pr-1 pb-2"
                  : "hidden"
              }
            >
              {GenerateButton()}
              <SuggestionAgent suggestions={suggestions} isProcessing={isProcessing} />
              <NextQuestionAgent
                nextQuestions={nextQuestions}
                isProcessing={isProcessing}
                onSendToIntelliAgent={(q) => {
                  setActiveTab("rag");
                  setPendingQuery(q);
                }}
              />
            </div>
            <div className={activeTab === "rag" ? "flex flex-col flex-1 min-h-0" : "hidden"}>
              <Suspense fallback={<div className="flex-1 min-h-0" aria-busy="true" />}><ContextAgent
                meetingId={meetingId}
                authToken={authToken}
                pendingQuery={pendingQuery}
                clearPendingQuery={clearPendingQuery}
              /></Suspense>
            </div>
            <div
              className={
                activeTab === "recap"
                  ? "flex flex-col gap-2 flex-1 overflow-y-auto custom-scrollbar min-h-0 pr-1 pb-2"
                  : "hidden"
              }
            >
              {GenerateButton()}
              <RecapAgent recap={recap} isProcessing={isProcessing} />
            </div>
            <div className={activeTab === "transcript" ? "flex flex-col flex-1 min-h-0" : "hidden"}>
              <Suspense fallback={<div className="flex-1 min-h-0" aria-busy="true" />}><LiveTranscript
                transcriptLines={transcriptLines}
                onClear={clearTranscript}
                onEnableCaptions={enableCaptions}
                meetingTitle={meetingTitle}
                ccUnavailable={ccUnavailable}
                tabAudioActive={tabAudioActive}
                tabAudioPending={tabAudioPending}
                isFxBrowser={isFxBrowser}
                onToggleTabAudio={toggleTabAudio}
              /></Suspense>
            </div>
          </div>
        </main>
      )}

      <Footer meetingId={meetingId} isEnded={isEnded} openUrl={openUrl} />

      <div className="mx-3 mb-2 px-2.5 py-0.5 flex items-center justify-between text-[10px] text-text-muted shrink-0">
        <span className="font-mono">{appVersion ? `v${appVersion} · ` : ""}Alt+M toggle</span>
        <M3eButton
          variant="text"
          size="extra-small"
          disabled={checkingUpdate}
          onClick={handleUpdateButtonClick}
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

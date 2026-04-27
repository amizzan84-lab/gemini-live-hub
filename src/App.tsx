/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, useCallback } from "react";
import { Mic, MicOff, Settings, Activity, Trash2, Clock, DollarSign, MessageSquare, RotateCcw, ShieldAlert } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { GoogleGenAI, Modality, LiveServerMessage } from "@google/genai";

// --- Pricing Constants ---
const PRICING = {
  INPUT_AUDIO_MIN: 0.005, // $0.005 per minute
  OUTPUT_AUDIO_MIN: 0.018, // $0.018 per minute
};

type Message = {
  role: "user" | "assistant";
  text: string;
  timestamp: number;
};

export default function App() {
  const [isActive, setIsActive] = useState(false);
  const [transcript, setTranscript] = useState<Message[]>([]);
  const [sessionStartTime, setSessionStartTime] = useState<number | null>(null);
  const [duration, setDuration] = useState(0);
  const [inputAudioDuration, setInputAudioDuration] = useState(0);
  const [outputAudioDuration, setOutputAudioDuration] = useState(0);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [lastSummary, setLastSummary] = useState<{
    duration: number;
    cost: number;
    userTurns: number;
    assistantTurns: number;
  } | null>(null);

  const sessionRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  
  // Audio playback queue
  const audioQueueRef = useRef<Int16Array[]>([]);
  const isPlayingRef = useRef(false);

  // --- Real-time Cost Calculation ---
  const estimatedInputCost = (inputAudioDuration / 60) * PRICING.INPUT_AUDIO_MIN;
  const estimatedOutputCost = (outputAudioDuration / 60) * PRICING.OUTPUT_AUDIO_MIN;
  const totalCost = estimatedInputCost + estimatedOutputCost;

  const addLog = useCallback((msg: string) => {
    setLogs(p => [...p.slice(-4), `[${new Date().toLocaleTimeString()}] ${msg}`]);
  }, []);

  // Auto-scroll transcript
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcript]);

  // Session timer
  useEffect(() => {
    let interval: number;
    if (isActive && sessionStartTime) {
      interval = window.setInterval(() => {
        setDuration(Math.floor((Date.now() - sessionStartTime) / 1000));
      }, 1000);
    }
    return () => clearInterval(interval);
  }, [isActive, sessionStartTime]);

  const addTranscriptMessage = useCallback((role: "user" | "assistant", text: string) => {
    const trimmedText = text.trim();
    if (!trimmedText) return;

    setTranscript(prev => {
      const lastMessage = prev[prev.length - 1];
      
      // If the last message is from the same role and within 10s, we consider updating or appending
      if (lastMessage && lastMessage.role === role && (Date.now() - lastMessage.timestamp < 10000)) {
        // If the new text starts with the old text, it's likely a cumulative update (e.g. partial transcription)
        if (trimmedText.startsWith(lastMessage.text) && trimmedText.length > lastMessage.text.length) {
          const updated = [...prev];
          updated[updated.length - 1] = { ...lastMessage, text: trimmedText, timestamp: Date.now() };
          return updated;
        }

        // If the text is exactly the same, ignore it
        if (trimmedText === lastMessage.text) {
          return prev;
        }

        // If it's a small chunk and the last message doesn't already contain it, check if we should append
        // This is tricky because we don't want to double-count. 
        // For Live API, transcriptions usually come in as full phrases or cumulative partials.
        // If it DOESN'T start with the last message, it might be a new word after a pause.
        const updated = [...prev];
        updated[updated.length - 1] = {
          ...lastMessage,
          text: lastMessage.text + (lastMessage.text.endsWith(" ") || trimmedText.startsWith(" ") ? "" : " ") + trimmedText,
          timestamp: Date.now()
        };
        return updated;
      }

      // Start new message block
      return [...prev, { role, text: trimmedText, timestamp: Date.now() }];
    });
  }, []);

  const handleLiveMessage = useCallback((message: LiveServerMessage) => {
    console.debug("Live Message Received:", message);
    
    // 1. Audio and Text from Model Turn (Direct output)
    const modelTurn = message.serverContent?.modelTurn;
    if (modelTurn?.parts) {
      modelTurn.parts.forEach((part) => {
        if (part.inlineData?.data) {
          try {
            const binaryString = atob(part.inlineData.data);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
              bytes[i] = binaryString.charCodeAt(i);
            }
            const pcmData = new Int16Array(bytes.buffer);
            
            setOutputAudioDuration((prev) => prev + pcmData.length / 24000);
            audioQueueRef.current.push(pcmData);
            if (!isPlayingRef.current) processAudioQueue();
          } catch (e) {
            addLog("Error processing output audio");
          }
        }
        
        if (part.text) {
          addTranscriptMessage("assistant", part.text);
        }
      });
    }

    // 2. Transcription handling (STT)
    const serverContent = message.serverContent;
    if (serverContent?.inputTranscription?.text) {
      addTranscriptMessage("user", serverContent.inputTranscription.text);
    }
    if (serverContent?.outputTranscription?.text) {
      addTranscriptMessage("assistant", serverContent.outputTranscription.text);
    }

    // 3. User reflections or text input
    const clientContent = (message as any).clientContent; 
    if (clientContent && clientContent.turns) {
      clientContent.turns.forEach((turn: any) => {
        turn.parts?.forEach((part: any) => {
          if (part.text) addTranscriptMessage("user", part.text);
        });
      });
    }

    // 4. Interruption handling
    if (message.serverContent?.interrupted) {
      addLog("Interrupted by user speech");
      audioQueueRef.current = [];
      isPlayingRef.current = false;
    }
  }, [addTranscriptMessage, addLog]);

  const processAudioQueue = async () => {
    if (audioQueueRef.current.length === 0 || !audioContextRef.current) {
      isPlayingRef.current = false;
      return;
    }

    isPlayingRef.current = true;
    const pcm = audioQueueRef.current.shift()!;
    
    // Convert Int16 to Float32 for playback
    const float32 = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      float32[i] = pcm[i] / 32768;
    }

    const buffer = audioContextRef.current.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const source = audioContextRef.current.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContextRef.current.destination);
    
    source.onended = () => {
      processAudioQueue();
    };
    
    source.start();
  };

  const startSession = async () => {
    addLog("Initializing Gemini Live API...");
    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY is not set. Please check your secrets/environment variables.");
      }

      const ai = new GoogleGenAI({ apiKey });

      // Create audio context early to satisfy user gesture requirement
      const audioCtx = new AudioContext({ sampleRate: 24000 });
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      audioContextRef.current = audioCtx;

      // Setup Microphone
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioStreamRef.current = stream;
      addLog("Microphone ready.");

      // Connect to Gemini Live
      const sessionPromise = ai.live.connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
          },
          systemInstruction: "You are a helpful and conversational AI assistant. Speak naturally and concisely. You MUST provide text transcripts for all your audio output.",
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
        callbacks: {
          onopen: () => {
            addLog("Gemini Live connected!");
            setIsActive(true);
            setSessionStartTime(Date.now());
            setTranscript([{ role: "assistant", text: "Hello! I'm ready to chat. How can I help you today?", timestamp: Date.now() }]);
          },
          onmessage: (msg) => handleLiveMessage(msg),
          onclose: (e) => {
            addLog(`Session closed. Code: ${e.code}, Reason: ${e.reason}`);
            stopSession();
          },
          onerror: (e) => {
            addLog(`API Connection Error: ${JSON.stringify(e)}`);
            console.error("Live Error", e);
          }
        }
      });

      sessionRef.current = await sessionPromise;

      addLog("Starting Audio Processing...");
      await audioCtx.audioWorklet.addModule("/pcm-processor.js");
      const workletNode = new AudioWorkletNode(audioCtx, "pcm-processor");
      workletNodeRef.current = workletNode;

      const source = audioCtx.createMediaStreamSource(stream);
      source.connect(workletNode);

      let pcmBuffer: Int16Array[] = [];
      let currentBufferSize = 0;

      workletNode.port.onmessage = (event) => {
        const pcmData = event.data; // Int16Array
        const session = sessionRef.current;
        
        if (session) {
          pcmBuffer.push(pcmData);
          currentBufferSize += pcmData.length;

          // Send when we have ~100ms or 2048 samples (128 samples * 16)
          if (currentBufferSize >= 4096) {
            const combined = new Int16Array(currentBufferSize);
            let offset = 0;
            for (const chunk of pcmBuffer) {
              combined.set(chunk, offset);
              offset += chunk.length;
            }

            const binaryString = String.fromCharCode(...new Uint8Array(combined.buffer));
            const base64 = btoa(binaryString);

            session.sendRealtimeInput({
              audio: {
                data: base64,
                mimeType: "audio/pcm;rate=24000"
              }
            });

            setInputAudioDuration(prev => prev + (currentBufferSize / 24000));
            pcmBuffer = [];
            currentBufferSize = 0;
          }
        }
      };

    } catch (err) {
      addLog(`Setup failed: ${err instanceof Error ? err.message : String(err)}`);
      console.error("Failed to start session", err);
    }
  };

  const stopSession = () => {
    if (!isActive && !sessionRef.current) return;
    addLog("Session stopping...");
    
    // Save summary
    const userTurns = transcript.filter(m => m.role === "user").length;
    const assistantTurns = transcript.filter(m => m.role === "assistant").length;
    
    setLastSummary({
      duration,
      cost: totalCost,
      userTurns,
      assistantTurns
    });
    setIsSummarizing(true);

    setIsActive(false);
    setSessionStartTime(null);
    
    if (sessionRef.current) {
      try {
        sessionRef.current.close();
      } catch (e) {}
      sessionRef.current = null;
    }
    
    if (audioStreamRef.current) {
        audioStreamRef.current.getTracks().forEach(t => t.stop());
        audioStreamRef.current = null;
    }

    if (audioContextRef.current) {
        audioContextRef.current.close();
        audioContextRef.current = null;
    }

    audioQueueRef.current = [];
    isPlayingRef.current = false;
  };

  const resetStats = () => {
    setTranscript([]);
    setDuration(0);
    setInputAudioDuration(0);
    setOutputAudioDuration(0);
    setLastSummary(null);
    setIsSummarizing(false);
    setLogs([]);
  };

  return (
    <div className="relative w-full min-h-screen bg-slate-950 flex flex-col md:flex-row p-4 md:p-6 gap-6 font-sans text-slate-100 overflow-hidden">
      {/* Mesh Background Elements */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden z-0">
        <div className="absolute top-[-10%] left-[-10%] w-[500px] h-[500px] bg-blue-600/20 rounded-full blur-[120px] opacity-50"></div>
        <div className="absolute bottom-[-10%] right-[-10%] w-[500px] h-[500px] bg-purple-600/20 rounded-full blur-[120px] opacity-50"></div>
      </div>

      {/* Left Panel: Main Interaction */}
      <div className="flex-[2] lg:flex-[3] flex flex-col gap-6 z-10 min-w-0 md:h-[calc(100vh-3rem)]">
        
        {/* Header / Status */}
        <div className="bg-white/5 backdrop-blur-xl border border-white/10 rounded-3xl p-6 flex flex-wrap items-center justify-between gap-4 transition-all duration-300 shadow-2xl shrink-0">
          <div className="flex items-center gap-4">
            <div className={`w-12 h-12 rounded-full flex items-center justify-center transition-all duration-500 shadow-lg ${
              isActive 
              ? 'bg-blue-500 shadow-blue-500/20' 
              : 'bg-white/10'
            }`}>
              {isActive ? <Activity className="w-6 h-6 text-white animate-pulse" /> : <Mic className="w-6 h-6 text-slate-400" />}
            </div>
            <div>
              <h1 className="font-semibold text-lg leading-tight">Gemini Live Hub</h1>
              <p className={`text-[10px] font-mono tracking-widest uppercase transition-colors duration-300 ${isActive ? 'text-blue-400' : 'text-slate-500'}`}>
                {isActive ? 'Session Active • Streaming' : 'Standby • Ready'}
              </p>
            </div>
          </div>
          <div className="text-right">
            <div className="text-[10px] text-slate-400 uppercase tracking-widest mb-1">Duration</div>
            <div className="text-2xl font-mono font-bold text-white tabular-nums">
              {Math.floor(duration/60).toString().padStart(2, '0')}:{(duration%60).toString().padStart(2, '0')}
            </div>
          </div>
        </div>

        {/* Visualizer / Interaction Area */}
        <div className="flex-1 bg-white/5 backdrop-blur-xl border border-white/10 rounded-[2rem] p-8 flex flex-col items-center justify-between relative overflow-hidden min-h-[400px] shadow-2xl">
          
          {/* Animated Waveform Wrapper */}
          <div className="absolute inset-0 flex items-center justify-center gap-2 h-full opacity-10 pointer-events-none">
            {[...Array(isActive ? 16 : 8)].map((_, i) => (
              <motion.div
                key={i}
                animate={isActive ? { height: [20, 120, 60, 160, 20] } : { height: 10 }}
                transition={isActive ? { duration: 1, repeat: Infinity, delay: i * 0.1 } : {}}
                className={`w-3 rounded-full ${isActive ? 'bg-blue-500' : 'bg-slate-700'}`}
              />
            ))}
          </div>

          <p className="text-slate-400 text-center max-w-sm relative z-10 font-medium px-4 text-lg">
            {isActive 
              ? "\"I'm listening closely... Ask me anything!\""
              : "\"Start the session to begin our conversation.\""}
          </p>

          {/* Action Button */}
          <div className="relative z-10 flex flex-col items-center my-6">
            <button 
              onClick={isActive ? stopSession : startSession}
              className={`w-24 h-24 md:w-32 md:h-32 rounded-full flex items-center justify-center transition-all duration-300 border-4 border-white/10 group shadow-2xl ${
                isActive 
                ? 'bg-red-500 hover:bg-red-600 shadow-[0_0_40px_rgba(239,68,68,0.3)]' 
                : 'bg-blue-600 hover:bg-blue-700 shadow-[0_0_40px_rgba(37,99,235,0.3)]'
              }`}
            >
              <div className={`transition-all duration-300 flex items-center justify-center ${isActive ? 'w-10 h-10 bg-white rounded shadow-md group-hover:scale-110' : 'text-white'}`}>
                {isActive ? null : <Mic size={48} />}
              </div>
            </button>
            <span className="mt-4 font-bold text-slate-300 uppercase text-[10px] tracking-widest">
              {isActive ? 'Stop Session' : 'Start Session'}
            </span>
          </div>

          <div className={`relative flex items-center gap-2 px-6 py-2 rounded-full border bg-white/5 border-white/10 text-[10px] font-bold uppercase tracking-[0.2em] ${isActive ? 'text-blue-400' : 'text-slate-500'}`}>
             <div className={`w-2 h-2 rounded-full ${isActive ? 'bg-blue-400 animate-pulse' : 'bg-slate-600'}`} />
             {isActive ? "Gemini Live Active" : "Gemini Live Idle"}
          </div>
        </div>
      </div>

      {/* Right Panel: Analytics & Log */}
      <div className="flex-1 lg:max-w-[450px] flex flex-col gap-6 z-10 min-w-0 md:h-[calc(100vh-3rem)]">
        
        {/* Cost & Stats */}
        <div className="bg-white/5 backdrop-blur-xl border border-white/10 rounded-3xl p-6 shadow-2xl shrink-0">
          <div className="flex justify-between items-center mb-6">
            <h2 className="text-[10px] font-bold text-slate-400 uppercase tracking-[0.2em]">Live Analytics</h2>
            <button 
              onClick={resetStats}
              className="p-1.5 rounded-lg hover:bg-white/10 text-slate-500 hover:text-slate-100 transition-all border border-transparent hover:border-white/10"
              title="Reset Stats"
            >
              <RotateCcw size={16} />
            </button>
          </div>
          
          <div className="grid grid-cols-2 gap-4 mb-6">
            <div className="p-4 bg-white/5 rounded-2xl border border-white/5">
              <div className="text-[9px] text-slate-500 uppercase font-bold mb-1">Input Stream</div>
              <div className="text-xl font-mono font-bold text-slate-100">{inputAudioDuration.toFixed(1)}s</div>
            </div>
            <div className="p-4 bg-white/5 rounded-2xl border border-white/5">
              <div className="text-[9px] text-slate-500 uppercase font-bold mb-1">Output Stream</div>
              <div className="text-xl font-mono font-bold text-slate-100">{outputAudioDuration.toFixed(1)}s</div>
            </div>
          </div>

          <div className="p-6 rounded-[2rem] bg-blue-600/10 border border-blue-500/20 relative overflow-hidden group">
            <div className="relative z-10">
                <div className="text-[10px] text-blue-400 uppercase font-black tracking-widest mb-1">Session Est. Cost</div>
                <div className="text-4xl font-mono font-bold text-white tabular-nums tracking-tighter">${totalCost.toFixed(5)}</div>
            </div>
            <div className="absolute top-1/2 right-4 -translate-y-1/2 opacity-5 scale-150 rotate-12 group-hover:opacity-10 transition-opacity">
                <Activity size={100} />
            </div>
          </div>
        </div>

        {/* Conversation Log */}
        <div className="flex-1 bg-white/5 backdrop-blur-xl border border-white/10 rounded-[2rem] p-6 flex flex-col min-h-0 shadow-2xl relative overflow-hidden group/transcript">
          <div className="absolute inset-0 bg-gradient-to-b from-blue-500/5 to-transparent pointer-events-none opacity-0 group-hover/transcript:opacity-100 transition-opacity duration-700" />
          
          <h2 className="text-[10px] font-black text-slate-500 uppercase tracking-[0.25em] mb-6 flex items-center justify-between relative z-10">
            <div className="flex items-center gap-2">
              <MessageSquare size={14} className="text-blue-500" />
              Transcript Log
            </div>
            {isActive && (
              <span className="flex items-center gap-1 text-blue-400">
                <span className="w-1 h-1 bg-blue-400 rounded-full animate-ping" />
                Live
              </span>
            )}
          </h2>

          <div className="flex-1 overflow-y-auto pr-2 custom-scrollbar space-y-4 relative z-10">
            {transcript.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-slate-600 gap-4 opacity-50">
                <Clock size={32} />
                <p className="text-xs uppercase font-bold tracking-widest">Awaiting interaction</p>
              </div>
            ) : transcript.map((msg, i) => (
              <motion.div 
                initial={{ opacity: 0, x: msg.role === 'user' ? 20 : -20 }}
                animate={{ opacity: 1, x: 0 }}
                key={i} 
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div className={`text-[9px] font-black uppercase tracking-widest mb-1.5 flex items-center gap-1.5 ${
                  msg.role === 'user' ? 'text-blue-400' : 'text-purple-400'
                }`}>
                  {msg.role}
                  {isActive && i === transcript.length - 1 && (
                    <span className="w-1 h-1 bg-current rounded-full animate-ping" />
                  )}
                </div>
                <div className={`max-w-[90%] text-sm leading-relaxed p-4 rounded-2xl border ${
                  msg.role === 'user' 
                  ? 'bg-blue-600/10 text-slate-200 rounded-tr-none border-blue-500/20 shadow-lg' 
                  : 'bg-purple-600/10 text-slate-100 rounded-tl-none border-purple-500/20 shadow-lg'
                }`}>
                  {msg.text}
                </div>
              </motion.div>
            ))}
            <div ref={transcriptEndRef} />
          </div>
        </div>

        {/* Status Log Panel */}
        {logs.length > 0 && (
          <div className="bg-white/5 backdrop-blur-md border border-white/10 rounded-2xl p-4 shadow-xl shrink-0">
             <h3 className="text-[8px] font-bold text-slate-500 uppercase tracking-[0.2em] mb-2 flex items-center gap-1.5">
               <Activity size={10} /> Status Log
             </h3>
             <div className="space-y-1 max-h-24 overflow-y-auto custom-scrollbar">
               {logs.map((log, i) => (
                 <div key={i} className="text-[9px] font-mono text-slate-500 overflow-hidden whitespace-nowrap text-ellipsis">
                   {log}
                 </div>
               ))}
             </div>
          </div>
        )}
      </div>

      {/* Overlay Summary Breakdown (The design's colored panel) */}
      {isSummarizing && lastSummary && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 sm:p-12">
           <div className="absolute inset-0 bg-slate-950/60 backdrop-blur-sm" onClick={() => setIsSummarizing(false)} />
           <div className="relative w-full max-w-lg bg-blue-900 border border-blue-500/30 rounded-[3rem] p-10 flex flex-col shadow-2xl">
                {/* Decorative inside summary */}
                <div className="absolute top-0 right-0 w-24 h-24 bg-blue-500/20 rounded-full blur-2xl -mr-12 -mt-12" />
                
                <h2 className="text-[10px] font-bold text-blue-300 uppercase tracking-[0.4em] mb-8 text-center">Session Statistics</h2>
                
                <div className="space-y-4 mb-8">
                <div className="flex justify-between items-center">
                    <span className="text-blue-400 text-[10px] font-bold uppercase tracking-widest">Duration reached</span>
                    <span className="text-lg font-mono font-bold text-white">{Math.floor(lastSummary.duration/60)}m {lastSummary.duration%60}s</span>
                </div>
                <div className="flex justify-between items-center">
                    <span className="text-blue-400 text-[10px] font-bold uppercase tracking-widest">Interaction Turns</span>
                    <span className="text-lg font-mono font-bold text-white">{lastSummary.userTurns + lastSummary.assistantTurns}</span>
                </div>
                <div className="flex justify-between items-center pt-4 border-t border-blue-500/20">
                    <span className="text-blue-400 text-[10px] font-bold uppercase tracking-widest">Total Estimated Cost</span>
                    <span className="text-3xl font-mono font-bold text-white tabular-nums">${lastSummary.cost.toFixed(5)}</span>
                </div>
                </div>

                <div className="bg-white/10 rounded-2xl p-4 mb-8 flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-blue-500 flex items-center justify-center shrink-0">
                    <ShieldAlert size={20} className="text-white" />
                </div>
                <p className="text-[10px] text-blue-200 leading-tight">
                    This breakdown is based on the tokens processed during your session. 
                </p>
                </div>

                <button 
                onClick={() => setIsSummarizing(false)}
                className="w-full py-5 bg-white text-blue-950 rounded-2xl font-black uppercase tracking-[0.2em] text-[10px] hover:bg-blue-50 transition-all active:scale-95"
                >
                Close Summary
                </button>
           </div>
        </div>
      )}
      
      <style>{`
        .custom-scrollbar::-webkit-scrollbar {
          width: 4px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: rgba(255, 255, 255, 0.1);
          border-radius: 10px;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover {
          background: rgba(255, 255, 255, 0.2);
        }
      `}</style>
    </div>
  );
}

function SummaryItem({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex justify-between items-center py-2 border-b border-white/5">
      <span className="text-sm text-zinc-500">{label}</span>
      <span className="text-sm font-mono text-zinc-200">{value}</span>
    </div>
  );
}

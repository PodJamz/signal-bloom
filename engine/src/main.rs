mod dsp;
mod graph;

use anyhow::{Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{BufferSize, SampleFormat, StreamConfig, SupportedBufferSize, SupportedStreamConfig};
use crossbeam_channel::{bounded, Receiver, Sender};
use crossbeam_queue::ArrayQueue;
use dsp::StereoFrame;
use graph::{Graph, RigState};
use serde::{Deserialize, Serialize};
use std::f32::consts::PI;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Command {
    Hello {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
    },
    ReplaceRig {
        rig: RigState,
    },
    StartRecording {
        path: String,
    },
    StopRecording,
    StartLooper {
        tempo: f32,
        bars: u32,
        metronome: bool,
        #[serde(rename = "countIn")]
        count_in: bool,
    },
    StopLooper,
    OverdubLooper,
    UndoLooperLayer,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Telemetry {
    input_peak: f32,
    output_peak: f32,
    cpu_load: f32,
    cpu_peak: f32,
    callback_count: u64,
    callbacks_over_50: u64,
    callbacks_over_100: u64,
    uptime_seconds: u64,
    sample_rate: u32,
    buffer_frames: u32,
    buffer_min: u32,
    buffer_max: u32,
    buffer_stable: bool,
    dropouts: u64,
    connected: bool,
    tuner_frequency: f32,
    tuner_confidence: f32,
    recording: bool,
    looper_state: &'static str,
    looper_can_undo: bool,
}

enum AudioCommand {
    Replace(Box<Graph>),
    StartLooper(Box<Looper>),
    StopLooper,
    OverdubLooper,
    UndoLooperLayer,
}

enum Retired {
    Graph(Box<Graph>),
    Looper(Box<Looper>),
}

struct Looper {
    frames: Vec<StereoFrame>,
    layer: Vec<StereoFrame>,
    position: usize,
    mode: LooperMode,
    can_undo: bool,
    overdub_remaining: usize,
    count_in_remaining: usize,
    beat_frames: usize,
    beat_position: usize,
    click_envelope: f32,
    click_phase: f32,
    sample_rate: f32,
    metronome: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum LooperMode {
    CountIn,
    Capturing,
    Playing,
    Overdubbing,
}

impl Looper {
    fn new(sample_rate: u32, tempo: f32, bars: u32, metronome: bool, count_in: bool) -> Self {
        let beat_frames = (sample_rate as f32 * 60.0 / tempo.clamp(40.0, 240.0)).round() as usize;
        let length = beat_frames * 4 * bars.clamp(1, 32) as usize;
        Self {
            frames: vec![
                StereoFrame {
                    left: 0.0,
                    right: 0.0
                };
                length.max(1)
            ],
            layer: vec![
                StereoFrame {
                    left: 0.0,
                    right: 0.0
                };
                length.max(1)
            ],
            position: 0,
            mode: if count_in {
                LooperMode::CountIn
            } else {
                LooperMode::Capturing
            },
            can_undo: false,
            overdub_remaining: 0,
            count_in_remaining: if count_in { beat_frames * 4 } else { 0 },
            beat_frames: beat_frames.max(1),
            beat_position: 0,
            click_envelope: 0.0,
            click_phase: 0.0,
            sample_rate: sample_rate as f32,
            metronome,
        }
    }

    fn process(&mut self, live: StereoFrame) -> StereoFrame {
        let output = match self.mode {
            LooperMode::CountIn => {
                self.count_in_remaining = self.count_in_remaining.saturating_sub(1);
                if self.count_in_remaining == 0 {
                    self.mode = LooperMode::Capturing;
                    self.position = 0;
                }
                live
            }
            LooperMode::Capturing => {
                self.frames[self.position] = live;
                self.position += 1;
                if self.position == self.frames.len() {
                    self.position = 0;
                    self.mode = LooperMode::Playing;
                }
                live
            }
            LooperMode::Playing => {
                let looped = self.frames[self.position];
                self.position = (self.position + 1) % self.frames.len();
                StereoFrame {
                    left: live.left + looped.left,
                    right: live.right + looped.right,
                }
            }
            LooperMode::Overdubbing => {
                let base = self.frames[self.position];
                let combined = StereoFrame {
                    left: base.left + live.left,
                    right: base.right + live.right,
                };
                self.layer[self.position] = combined;
                self.position = (self.position + 1) % self.frames.len();
                self.overdub_remaining = self.overdub_remaining.saturating_sub(1);
                if self.overdub_remaining == 0 {
                    std::mem::swap(&mut self.frames, &mut self.layer);
                    self.mode = LooperMode::Playing;
                    self.can_undo = true;
                }
                combined
            }
        };
        if !self.metronome {
            return output;
        }
        if self.beat_position == 0 {
            self.click_envelope = 0.18;
            self.click_phase = 0.0;
        }
        self.beat_position = (self.beat_position + 1) % self.beat_frames;
        let click = self.click_phase.sin() * self.click_envelope;
        self.click_phase += 2.0 * PI * 1_200.0 / self.sample_rate;
        self.click_envelope *= (-1.0 / (self.sample_rate * 0.018)).exp();
        StereoFrame {
            left: output.left + click,
            right: output.right + click,
        }
    }

    fn start_overdub(&mut self) {
        if self.mode == LooperMode::Playing {
            self.mode = LooperMode::Overdubbing;
            self.can_undo = false;
            self.overdub_remaining = self.frames.len();
        }
    }

    fn undo_layer(&mut self) {
        if self.can_undo && self.mode == LooperMode::Playing {
            std::mem::swap(&mut self.frames, &mut self.layer);
            self.can_undo = false;
        }
    }
}

#[derive(Clone, Copy)]
struct RecordFrame {
    dry: f32,
    wet: StereoFrame,
}

enum WriterCommand {
    Start { path: PathBuf, sample_rate: u32 },
    Stop,
}

fn main() -> Result<()> {
    if std::env::args().any(|argument| argument == "--list-devices") {
        return list_devices();
    }
    let (commands_tx, commands_rx) = bounded::<AudioCommand>(32);
    let input_peak = Arc::new(AtomicU32::new((-60.0_f32).to_bits()));
    let output_peak = Arc::new(AtomicU32::new((-60.0_f32).to_bits()));
    let dropouts = Arc::new(AtomicU64::new(0));
    let sample_rate = Arc::new(AtomicU32::new(48_000));
    let buffer_frames = Arc::new(AtomicU32::new(128));
    let cpu_load = Arc::new(AtomicU32::new(0.0_f32.to_bits()));
    let cpu_peak = Arc::new(AtomicU32::new(0.0_f32.to_bits()));
    let callback_count = Arc::new(AtomicU64::new(0));
    let input_callback_count = Arc::new(AtomicU64::new(0));
    let callbacks_over_50 = Arc::new(AtomicU64::new(0));
    let callbacks_over_100 = Arc::new(AtomicU64::new(0));
    let buffer_min = Arc::new(AtomicU32::new(u32::MAX));
    let buffer_max = Arc::new(AtomicU32::new(0));
    let tuner_frequency = Arc::new(AtomicU32::new(0.0_f32.to_bits()));
    let tuner_confidence = Arc::new(AtomicU32::new(0.0_f32.to_bits()));
    let pitch_samples = Arc::new(ArrayQueue::<f32>::new(8_192));
    let recording = Arc::new(AtomicBool::new(false));
    let looper_state = Arc::new(AtomicU32::new(0));
    let looper_can_undo = Arc::new(AtomicBool::new(false));
    let (record_frames_tx, record_frames_rx) = bounded::<RecordFrame>(65_536);
    let (writer_commands_tx, writer_commands_rx) = bounded::<WriterCommand>(8);
    thread::Builder::new()
        .name("signal-bloom-wav-writer".into())
        .spawn(move || run_writer(writer_commands_rx, record_frames_rx))?;
    let pitch_samples_worker = Arc::clone(&pitch_samples);
    let pitch_frequency_worker = Arc::clone(&tuner_frequency);
    let pitch_confidence_worker = Arc::clone(&tuner_confidence);
    let pitch_sample_rate = Arc::clone(&sample_rate);
    thread::Builder::new()
        .name("signal-bloom-tuner".into())
        .spawn(move || {
            run_tuner(
                pitch_samples_worker,
                pitch_sample_rate,
                pitch_frequency_worker,
                pitch_confidence_worker,
            )
        })?;
    let (reclaim_tx, reclaim_rx) = bounded::<Retired>(8);
    thread::Builder::new()
        .name("signal-bloom-reclaimer".into())
        .spawn(move || {
            while let Ok(retired) = reclaim_rx.recv() {
                match retired {
                    Retired::Graph(graph) => drop(graph),
                    Retired::Looper(looper) => drop(looper),
                }
            }
        })?;

    let audio_input_peak = Arc::clone(&input_peak);
    let audio_output_peak = Arc::clone(&output_peak);
    let audio_dropouts = Arc::clone(&dropouts);
    let audio_sample_rate = Arc::clone(&sample_rate);
    let audio_buffer_frames = Arc::clone(&buffer_frames);
    let audio_cpu_load = Arc::clone(&cpu_load);
    let audio_cpu_peak = Arc::clone(&cpu_peak);
    let audio_callback_count = Arc::clone(&callback_count);
    let audio_input_callback_count = Arc::clone(&input_callback_count);
    let audio_callbacks_over_50 = Arc::clone(&callbacks_over_50);
    let audio_callbacks_over_100 = Arc::clone(&callbacks_over_100);
    let audio_buffer_min = Arc::clone(&buffer_min);
    let audio_buffer_max = Arc::clone(&buffer_max);
    let audio_pitch_samples = Arc::clone(&pitch_samples);
    let audio_recording = Arc::clone(&recording);
    let audio_looper_state = Arc::clone(&looper_state);
    let audio_looper_can_undo = Arc::clone(&looper_can_undo);
    thread::Builder::new()
        .name("signal-bloom-audio".into())
        .spawn(move || {
            if let Err(error) = run_audio(
                commands_rx,
                audio_input_peak,
                audio_output_peak,
                audio_dropouts,
                audio_sample_rate,
                audio_buffer_frames,
                audio_cpu_load,
                audio_cpu_peak,
                audio_callback_count,
                audio_input_callback_count,
                audio_callbacks_over_50,
                audio_callbacks_over_100,
                audio_buffer_min,
                audio_buffer_max,
                reclaim_tx,
                audio_pitch_samples,
                audio_recording,
                audio_looper_state,
                audio_looper_can_undo,
                record_frames_tx,
            ) {
                let _ = writeln!(io::stderr(), "audio unavailable: {error:#}");
                std::process::exit(1);
            }
        })?;

    let telemetry_input = Arc::clone(&input_peak);
    let telemetry_output = Arc::clone(&output_peak);
    let telemetry_tuner_frequency = Arc::clone(&tuner_frequency);
    let telemetry_tuner_confidence = Arc::clone(&tuner_confidence);
    let telemetry_sample_rate = Arc::clone(&sample_rate);
    let telemetry_buffer_frames = Arc::clone(&buffer_frames);
    let telemetry_cpu_load = Arc::clone(&cpu_load);
    let telemetry_cpu_peak = Arc::clone(&cpu_peak);
    let telemetry_callback_count = Arc::clone(&callback_count);
    let telemetry_input_callback_count = Arc::clone(&input_callback_count);
    let telemetry_callbacks_over_50 = Arc::clone(&callbacks_over_50);
    let telemetry_callbacks_over_100 = Arc::clone(&callbacks_over_100);
    let telemetry_buffer_min = Arc::clone(&buffer_min);
    let telemetry_buffer_max = Arc::clone(&buffer_max);
    let telemetry_recording = Arc::clone(&recording);
    let telemetry_looper_state = Arc::clone(&looper_state);
    let telemetry_looper_can_undo = Arc::clone(&looper_can_undo);
    let telemetry_started = Instant::now();
    thread::Builder::new()
        .name("signal-bloom-telemetry".into())
        .spawn(move || {
            let mut previous_input_callbacks = 0_u64;
            let mut previous_output_callbacks = 0_u64;
            loop {
                let observed_buffer = telemetry_buffer_frames.load(Ordering::Relaxed);
                let input_callbacks = telemetry_input_callback_count.load(Ordering::Relaxed);
                let output_callbacks = telemetry_callback_count.load(Ordering::Relaxed);
                let telemetry = Telemetry {
                    input_peak: f32::from_bits(telemetry_input.load(Ordering::Relaxed)),
                    output_peak: f32::from_bits(telemetry_output.load(Ordering::Relaxed)),
                    cpu_load: f32::from_bits(telemetry_cpu_load.load(Ordering::Relaxed)),
                    cpu_peak: f32::from_bits(telemetry_cpu_peak.load(Ordering::Relaxed)),
                    callback_count: output_callbacks,
                    callbacks_over_50: telemetry_callbacks_over_50.load(Ordering::Relaxed),
                    callbacks_over_100: telemetry_callbacks_over_100.load(Ordering::Relaxed),
                    uptime_seconds: telemetry_started.elapsed().as_secs(),
                    sample_rate: telemetry_sample_rate.load(Ordering::Relaxed),
                    buffer_frames: observed_buffer,
                    buffer_min: telemetry_buffer_min
                        .load(Ordering::Relaxed)
                        .min(observed_buffer),
                    buffer_max: telemetry_buffer_max
                        .load(Ordering::Relaxed)
                        .max(observed_buffer),
                    buffer_stable: matches!(observed_buffer, 64 | 128),
                    dropouts: dropouts.load(Ordering::Relaxed),
                    connected: input_callbacks > previous_input_callbacks
                        && output_callbacks > previous_output_callbacks,
                    tuner_frequency: f32::from_bits(
                        telemetry_tuner_frequency.load(Ordering::Relaxed),
                    ),
                    tuner_confidence: f32::from_bits(
                        telemetry_tuner_confidence.load(Ordering::Relaxed),
                    ),
                    recording: telemetry_recording.load(Ordering::Relaxed),
                    looper_state: match telemetry_looper_state.load(Ordering::Relaxed) {
                        1 => "countingIn",
                        2 => "capturing",
                        3 => "playing",
                        4 => "overdubbing",
                        _ => "off",
                    },
                    looper_can_undo: telemetry_looper_can_undo.load(Ordering::Relaxed),
                };
                previous_input_callbacks = input_callbacks;
                previous_output_callbacks = output_callbacks;
                let envelope = serde_json::json!({ "type": "telemetry", "telemetry": telemetry });
                if write_frame(&envelope).is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
        })?;

    read_commands(commands_tx, sample_rate, recording, writer_commands_tx)
}

fn read_commands(
    sender: Sender<AudioCommand>,
    sample_rate: Arc<AtomicU32>,
    recording: Arc<AtomicBool>,
    writer: Sender<WriterCommand>,
) -> Result<()> {
    let mut stdin = io::stdin().lock();
    loop {
        let mut header = [0_u8; 4];
        if stdin.read_exact(&mut header).is_err() {
            return Ok(());
        }
        let length = u32::from_be_bytes(header) as usize;
        if length > 1_048_576 {
            anyhow::bail!("frame exceeded limit");
        }
        let mut payload = vec![0_u8; length];
        stdin.read_exact(&mut payload)?;
        match serde_json::from_slice::<Command>(&payload)? {
            Command::Hello { protocol_version } if protocol_version == 1 => {}
            Command::Hello { .. } => anyhow::bail!("unsupported protocol"),
            Command::ReplaceRig { rig } => {
                let prepared = Box::new(Graph::from_rig(
                    &rig,
                    sample_rate.load(Ordering::Acquire) as f32,
                ));
                let _ = sender.try_send(AudioCommand::Replace(prepared));
            }
            Command::StartRecording { path } => {
                recording.store(false, Ordering::Release);
                writer
                    .send(WriterCommand::Start {
                        path: PathBuf::from(path),
                        sample_rate: sample_rate.load(Ordering::Acquire),
                    })
                    .context("recorder unavailable")?;
                recording.store(true, Ordering::Release);
            }
            Command::StopRecording => {
                recording.store(false, Ordering::Release);
                writer
                    .send(WriterCommand::Stop)
                    .context("recorder unavailable")?;
            }
            Command::StartLooper {
                tempo,
                bars,
                metronome,
                count_in,
            } => {
                let looper = Box::new(Looper::new(
                    sample_rate.load(Ordering::Acquire),
                    tempo,
                    bars,
                    metronome,
                    count_in,
                ));
                let _ = sender.try_send(AudioCommand::StartLooper(looper));
            }
            Command::StopLooper => {
                let _ = sender.try_send(AudioCommand::StopLooper);
            }
            Command::OverdubLooper => {
                let _ = sender.try_send(AudioCommand::OverdubLooper);
            }
            Command::UndoLooperLayer => {
                let _ = sender.try_send(AudioCommand::UndoLooperLayer);
            }
        }
    }
}

fn run_audio(
    commands: Receiver<AudioCommand>,
    input_peak: Arc<AtomicU32>,
    output_peak: Arc<AtomicU32>,
    dropouts: Arc<AtomicU64>,
    active_sample_rate: Arc<AtomicU32>,
    active_buffer_frames: Arc<AtomicU32>,
    cpu_load: Arc<AtomicU32>,
    cpu_peak: Arc<AtomicU32>,
    callback_count: Arc<AtomicU64>,
    input_callback_count: Arc<AtomicU64>,
    callbacks_over_50: Arc<AtomicU64>,
    callbacks_over_100: Arc<AtomicU64>,
    buffer_min: Arc<AtomicU32>,
    buffer_max: Arc<AtomicU32>,
    reclaim: Sender<Retired>,
    pitch_samples: Arc<ArrayQueue<f32>>,
    recording: Arc<AtomicBool>,
    looper_state: Arc<AtomicU32>,
    looper_can_undo: Arc<AtomicBool>,
    record_frames: Sender<RecordFrame>,
) -> Result<()> {
    let host = cpal::default_host();
    let input = configured_device(&host, "SIGNAL_BLOOM_INPUT_ID")
        .or_else(|| host.default_input_device())
        .context("no input device")?;
    let output = configured_device(&host, "SIGNAL_BLOOM_OUTPUT_ID")
        .or_else(|| host.default_output_device())
        .context("no output device")?;
    let supported = output
        .supported_output_configs()?
        .filter(|range| {
            range.sample_format() == SampleFormat::F32
                && range.min_sample_rate() <= 48_000
                && range.max_sample_rate() >= 48_000
        })
        .min_by_key(|range| range.channels().abs_diff(2))
        .map(|range| range.with_sample_rate(48_000))
        .unwrap_or(output.default_output_config()?);
    if supported.sample_format() != SampleFormat::F32 {
        anyhow::bail!("output device must support f32");
    }
    let target_rate = supported.sample_rate();
    let input_supported = input
        .supported_input_configs()?
        .filter(|range| {
            range.sample_format() == SampleFormat::F32
                && range.min_sample_rate() <= target_rate
                && range.max_sample_rate() >= target_rate
        })
        .min_by_key(|range| range.channels().abs_diff(1))
        .map(|range| range.with_sample_rate(target_rate))
        .context("input and output do not share an f32 sample rate")?;
    let config = preferred_stream_config(&supported);
    let input_config = preferred_stream_config(&input_supported);
    let sample_rate = config.sample_rate as f32;
    active_sample_rate.store(config.sample_rate, Ordering::Release);
    let channels = config.channels as usize;
    let input_channels = input_config.channels as usize;
    let ring = Arc::new(ArrayQueue::<f32>::new(sample_rate as usize));
    let input_ring = Arc::clone(&ring);
    let input_peak_for_callback = Arc::clone(&input_peak);
    let input_callback_count_for_callback = Arc::clone(&input_callback_count);
    let input_dropouts = Arc::clone(&dropouts);
    let input_pitch_samples = Arc::clone(&pitch_samples);
    let mut pitch_decimator = 0_u8;
    let input_stream = input.build_input_stream(
        &input_config,
        move |data: &[f32], _| {
            let mut peak = 0.0_f32;
            for frame in data.chunks(input_channels) {
                let sample = frame.first().copied().unwrap_or(0.0);
                peak = peak.max(sample.abs());
                pitch_decimator = pitch_decimator.wrapping_add(1);
                if pitch_decimator % 2 == 0 {
                    let _ = input_pitch_samples.push(sample);
                }
                if input_ring.push(sample).is_err() {
                    let _ = input_ring.pop();
                    let _ = input_ring.push(sample);
                }
            }
            input_callback_count_for_callback.fetch_add(1, Ordering::Relaxed);
            input_peak_for_callback.store(linear_to_db(peak).to_bits(), Ordering::Relaxed);
        },
        move |error| {
            input_dropouts.fetch_add(1, Ordering::Relaxed);
            let _ = writeln!(io::stderr(), "input stream failed: {error}");
            std::process::exit(2);
        },
        None,
    )?;
    let mut graph = Box::new(Graph::from_rig(
        &RigState {
            input_gain: 0.0,
            output_gain: -3.0,
            global_bypass: false,
            chain: vec![],
        },
        sample_rate,
    ));
    let mut fading_graph: Option<Box<Graph>> = None;
    let fade_total = (sample_rate * 0.008).max(1.0) as usize;
    let mut fade_remaining = 0_usize;
    let mut looper: Option<Box<Looper>> = None;
    let mut deadline = Instant::now();

    let output_ring = Arc::clone(&ring);
    let output_dropouts = Arc::clone(&dropouts);
    let output_dropouts_error = Arc::clone(&dropouts);
    let stream = match supported.sample_format() {
        SampleFormat::F32 => output.build_output_stream(
            &config,
            move |data: &mut [f32], _| {
                let started = Instant::now();
                while let Ok(command) = commands.try_recv() {
                    match command {
                        AudioCommand::Replace(mut prepared) => {
                            if let Some(interrupted) = fading_graph.take() {
                                if let Err(error) = reclaim.try_send(Retired::Graph(interrupted)) {
                                    if let Retired::Graph(retired) = error.into_inner() {
                                        Box::leak(retired);
                                    }
                                }
                            }
                            std::mem::swap(&mut graph, &mut prepared);
                            fading_graph = Some(prepared);
                            fade_remaining = fade_total;
                        }
                        AudioCommand::StartLooper(next) => {
                            let initial_state = if next.mode == LooperMode::CountIn {
                                1
                            } else {
                                2
                            };
                            if let Some(previous) = looper.replace(next) {
                                if let Err(error) = reclaim.try_send(Retired::Looper(previous)) {
                                    if let Retired::Looper(retired) = error.into_inner() {
                                        Box::leak(retired);
                                    }
                                }
                            }
                            looper_state.store(initial_state, Ordering::Relaxed);
                            looper_can_undo.store(false, Ordering::Relaxed);
                        }
                        AudioCommand::StopLooper => {
                            if let Some(previous) = looper.take() {
                                if let Err(error) = reclaim.try_send(Retired::Looper(previous)) {
                                    if let Retired::Looper(retired) = error.into_inner() {
                                        Box::leak(retired);
                                    }
                                }
                            }
                            looper_state.store(0, Ordering::Relaxed);
                            looper_can_undo.store(false, Ordering::Relaxed);
                        }
                        AudioCommand::OverdubLooper => {
                            if let Some(active_looper) = &mut looper {
                                active_looper.start_overdub();
                            }
                        }
                        AudioCommand::UndoLooperLayer => {
                            if let Some(active_looper) = &mut looper {
                                active_looper.undo_layer();
                            }
                        }
                    }
                }
                let mut peak = 0.0_f32;
                for frame in data.chunks_mut(channels) {
                    let input_sample = output_ring.pop().unwrap_or(0.0);
                    let input_frame = StereoFrame {
                        left: input_sample,
                        right: input_sample,
                    };
                    let current = graph.process(input_frame);
                    let processed = if fade_remaining > 0 {
                        if let Some(previous) = &mut fading_graph {
                            let old = previous.process(input_frame);
                            let amount = 1.0 - fade_remaining as f32 / fade_total as f32;
                            fade_remaining -= 1;
                            StereoFrame {
                                left: old.left * (1.0 - amount) + current.left * amount,
                                right: old.right * (1.0 - amount) + current.right * amount,
                            }
                        } else {
                            current
                        }
                    } else {
                        current
                    };
                    let processed = if let Some(active_looper) = &mut looper {
                        active_looper.process(processed)
                    } else {
                        processed
                    };
                    if recording.load(Ordering::Relaxed) {
                        let _ = record_frames.try_send(RecordFrame {
                            dry: input_sample,
                            wet: processed,
                        });
                    }
                    if let Some(left) = frame.get_mut(0) {
                        *left = processed.left;
                    }
                    if let Some(right) = frame.get_mut(1) {
                        *right = processed.right;
                    }
                    for extra in frame.iter_mut().skip(2) {
                        *extra = 0.0;
                    }
                    peak = peak.max(processed.left.abs()).max(processed.right.abs());
                }
                if fade_remaining == 0 {
                    if let Some(finished) = fading_graph.take() {
                        if let Err(error) = reclaim.try_send(Retired::Graph(finished)) {
                            // Never deallocate a retired graph on the audio callback.
                            if let Retired::Graph(retired) = error.into_inner() {
                                Box::leak(retired);
                            }
                        }
                    }
                }
                if let Some(active_looper) = &looper {
                    looper_state.store(
                        match active_looper.mode {
                            LooperMode::CountIn => 1,
                            LooperMode::Capturing => 2,
                            LooperMode::Playing => 3,
                            LooperMode::Overdubbing => 4,
                        },
                        Ordering::Relaxed,
                    );
                    looper_can_undo.store(active_looper.can_undo, Ordering::Relaxed);
                }
                output_peak.store(linear_to_db(peak).to_bits(), Ordering::Relaxed);
                let period = Duration::from_secs_f64(
                    data.len() as f64 / channels as f64 / sample_rate as f64,
                );
                let observed_frames = (data.len() / channels) as u32;
                let observed_load =
                    (started.elapsed().as_secs_f64() / period.as_secs_f64()).min(9.99) as f32;
                active_buffer_frames.store(observed_frames, Ordering::Relaxed);
                buffer_min.fetch_min(observed_frames, Ordering::Relaxed);
                buffer_max.fetch_max(observed_frames, Ordering::Relaxed);
                callback_count.fetch_add(1, Ordering::Relaxed);
                if observed_load >= 0.5 {
                    callbacks_over_50.fetch_add(1, Ordering::Relaxed);
                }
                if observed_load >= 1.0 {
                    callbacks_over_100.fetch_add(1, Ordering::Relaxed);
                }
                cpu_load.store(observed_load.to_bits(), Ordering::Relaxed);
                update_atomic_max_f32(&cpu_peak, observed_load);
                if started > deadline + period {
                    output_dropouts.fetch_add(1, Ordering::Relaxed);
                }
                deadline = started;
            },
            move |error| {
                output_dropouts_error.fetch_add(1, Ordering::Relaxed);
                let _ = writeln!(io::stderr(), "output stream failed: {error}");
                std::process::exit(2);
            },
            None,
        )?,
        format => anyhow::bail!("unsupported output format {format:?}"),
    };
    input_stream.play()?;
    stream.play()?;
    loop {
        thread::park();
    }
}

fn configured_device(host: &cpal::Host, variable: &str) -> Option<cpal::Device> {
    let raw = std::env::var(variable).ok()?;
    let id = cpal::DeviceId::from_str(&raw).ok()?;
    host.device_by_id(&id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceInfo {
    id: String,
    name: String,
    is_default: bool,
}

#[derive(Serialize)]
struct DeviceCatalog {
    inputs: Vec<DeviceInfo>,
    outputs: Vec<DeviceInfo>,
}

fn list_devices() -> Result<()> {
    let host = cpal::default_host();
    let default_input = host
        .default_input_device()
        .and_then(|device| device.id().ok())
        .map(|id| id.to_string());
    let default_output = host
        .default_output_device()
        .and_then(|device| device.id().ok())
        .map(|id| id.to_string());
    let inputs = host
        .input_devices()?
        .filter_map(|device| {
            device.supported_input_configs().ok()?.next()?;
            let id = device.id().ok()?.to_string();
            let name = device.description().ok()?.name().to_string();
            Some(DeviceInfo {
                is_default: default_input.as_deref() == Some(id.as_str()),
                id,
                name,
            })
        })
        .collect();
    let outputs = host
        .output_devices()?
        .filter_map(|device| {
            device.supported_output_configs().ok()?.next()?;
            let id = device.id().ok()?.to_string();
            let name = device.description().ok()?.name().to_string();
            Some(DeviceInfo {
                is_default: default_output.as_deref() == Some(id.as_str()),
                id,
                name,
            })
        })
        .collect();
    serde_json::to_writer(io::stdout().lock(), &DeviceCatalog { inputs, outputs })?;
    Ok(())
}

fn preferred_stream_config(supported: &SupportedStreamConfig) -> StreamConfig {
    let mut config: StreamConfig = supported.clone().into();
    if matches!(
        supported.buffer_size(),
        SupportedBufferSize::Range { min, max } if *min <= 128 && *max >= 128
    ) {
        config.buffer_size = BufferSize::Fixed(128);
    }
    config
}

type WavFile = hound::WavWriter<std::io::BufWriter<std::fs::File>>;

fn run_writer(commands: Receiver<WriterCommand>, frames: Receiver<RecordFrame>) {
    let mut wet: Option<WavFile> = None;
    let mut dry: Option<WavFile> = None;

    loop {
        crossbeam_channel::select! {
            recv(commands) -> command => match command {
                Ok(WriterCommand::Start { path, sample_rate }) => {
                    finalize_writers(&mut wet, &mut dry);
                    while frames.try_recv().is_ok() {}
                    match create_writers(&path, sample_rate) {
                        Ok((wet_writer, dry_writer)) => {
                            wet = Some(wet_writer);
                            dry = Some(dry_writer);
                        }
                        Err(error) => {
                            let _ = writeln!(io::stderr(), "could not start recording: {error:#}");
                        }
                    }
                }
                Ok(WriterCommand::Stop) => {
                    while let Ok(frame) = frames.try_recv() {
                        write_record_frame(&mut wet, &mut dry, frame);
                    }
                    finalize_writers(&mut wet, &mut dry);
                }
                Err(_) => {
                    finalize_writers(&mut wet, &mut dry);
                    return;
                }
            },
            recv(frames) -> frame => match frame {
                Ok(frame) => write_record_frame(&mut wet, &mut dry, frame),
                Err(_) => {
                    finalize_writers(&mut wet, &mut dry);
                    return;
                }
            }
        }
    }
}

fn create_writers(path: &Path, sample_rate: u32) -> Result<(WavFile, WavFile)> {
    let wet_spec = hound::WavSpec {
        channels: 2,
        sample_rate,
        bits_per_sample: 24,
        sample_format: hound::SampleFormat::Int,
    };
    let dry_spec = hound::WavSpec {
        channels: 1,
        ..wet_spec
    };
    let dry_name = format!(
        "{}-dry.wav",
        path.file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("Signal Bloom Riff")
    );
    let dry_path = path.with_file_name(dry_name);
    let wet = hound::WavWriter::create(path, wet_spec)
        .with_context(|| format!("create {}", path.display()))?;
    let dry = hound::WavWriter::create(&dry_path, dry_spec)
        .with_context(|| format!("create {}", dry_path.display()))?;
    Ok((wet, dry))
}

fn write_record_frame(wet: &mut Option<WavFile>, dry: &mut Option<WavFile>, frame: RecordFrame) {
    let to_pcm24 = |sample: f32| -> i32 { (sample.clamp(-1.0, 1.0) * 8_388_607.0).round() as i32 };
    if let Some(writer) = wet {
        if writer.write_sample(to_pcm24(frame.wet.left)).is_err()
            || writer.write_sample(to_pcm24(frame.wet.right)).is_err()
        {
            let _ = wet.take().and_then(|writer| writer.finalize().ok());
        }
    }
    if let Some(writer) = dry {
        if writer.write_sample(to_pcm24(frame.dry)).is_err() {
            let _ = dry.take().and_then(|writer| writer.finalize().ok());
        }
    }
}

fn finalize_writers(wet: &mut Option<WavFile>, dry: &mut Option<WavFile>) {
    if let Some(writer) = wet.take() {
        let _ = writer.finalize();
    }
    if let Some(writer) = dry.take() {
        let _ = writer.finalize();
    }
}

fn run_tuner(
    samples: Arc<ArrayQueue<f32>>,
    sample_rate: Arc<AtomicU32>,
    frequency: Arc<AtomicU32>,
    confidence: Arc<AtomicU32>,
) {
    const WINDOW: usize = 2_048;
    let mut window = [0.0_f32; WINDOW];
    loop {
        let mut count = 0;
        while count < WINDOW {
            if let Some(sample) = samples.pop() {
                window[count] = sample;
                count += 1;
            } else {
                thread::sleep(Duration::from_millis(1));
            }
        }
        let effective_rate = sample_rate.load(Ordering::Relaxed) as f32 / 2.0;
        let (detected, certainty) = detect_pitch(&window, effective_rate);
        frequency.store(detected.to_bits(), Ordering::Relaxed);
        confidence.store(certainty.to_bits(), Ordering::Relaxed);
        while samples.len() > WINDOW / 2 {
            let _ = samples.pop();
        }
    }
}

fn detect_pitch(samples: &[f32], sample_rate: f32) -> (f32, f32) {
    let mean = samples.iter().sum::<f32>() / samples.len() as f32;
    let rms = (samples
        .iter()
        .map(|sample| (sample - mean).powi(2))
        .sum::<f32>()
        / samples.len() as f32)
        .sqrt();
    if rms < 0.003 {
        return (0.0, 0.0);
    }

    let min_lag = (sample_rate / 1_000.0) as usize;
    let max_lag = ((sample_rate / 65.0) as usize).min(samples.len() / 2);
    let mut best_lag = 0;
    let mut best_correlation = 0.0_f32;
    for lag in min_lag.max(1)..=max_lag {
        let normalized = normalized_correlation(samples, mean, lag);
        if normalized > best_correlation {
            best_correlation = normalized;
            best_lag = lag;
        }
    }
    // Prefer the earliest near-equivalent peak. Pure autocorrelation often gives
    // a mathematically perfect peak at two periods and would report an octave low.
    if best_lag > 0 {
        for lag in min_lag.max(2)..best_lag {
            let previous = normalized_correlation(samples, mean, lag - 1);
            let current = normalized_correlation(samples, mean, lag);
            let next = normalized_correlation(samples, mean, lag + 1);
            if current >= best_correlation * 0.97 && current >= previous && current >= next {
                best_lag = lag;
                best_correlation = current;
                break;
            }
        }
    }
    if best_lag == 0 || best_correlation < 0.55 {
        (0.0, best_correlation.max(0.0))
    } else {
        let before = normalized_correlation(samples, mean, best_lag.saturating_sub(1));
        let center = normalized_correlation(samples, mean, best_lag);
        let after = normalized_correlation(samples, mean, best_lag + 1);
        let denominator = before - 2.0 * center + after;
        let offset = if denominator.abs() > 1.0e-6 {
            (0.5 * (before - after) / denominator).clamp(-0.5, 0.5)
        } else {
            0.0
        };
        (sample_rate / (best_lag as f32 + offset), best_correlation)
    }
}

fn normalized_correlation(samples: &[f32], mean: f32, lag: usize) -> f32 {
    let mut correlation = 0.0;
    let mut energy_a = 0.0;
    let mut energy_b = 0.0;
    for index in 0..samples.len() - lag {
        let a = samples[index] - mean;
        let b = samples[index + lag] - mean;
        correlation += a * b;
        energy_a += a * a;
        energy_b += b * b;
    }
    correlation / (energy_a * energy_b).sqrt().max(1.0e-9)
}

fn write_frame<T: Serialize>(value: &T) -> Result<()> {
    let payload = serde_json::to_vec(value)?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&(payload.len() as u32).to_be_bytes())?;
    stdout.write_all(&payload)?;
    stdout.flush()?;
    Ok(())
}

fn linear_to_db(value: f32) -> f32 {
    if value <= 0.000_001 {
        -60.0
    } else {
        (20.0 * value.log10()).max(-60.0)
    }
}

fn update_atomic_max_f32(target: &AtomicU32, value: f32) {
    let mut current = target.load(Ordering::Relaxed);
    while value > f32::from_bits(current) {
        match target.compare_exchange_weak(
            current,
            value.to_bits(),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(observed) => current = observed,
        }
    }
}

#[cfg(test)]
mod looper_tests {
    use super::{Looper, LooperMode, StereoFrame};

    #[test]
    fn captures_one_pass_then_plays_it_back() {
        let mut looper = Looper::new(4, 240.0, 1, false, false);
        for value in 1..=4 {
            let frame = looper.process(StereoFrame {
                left: value as f32,
                right: -(value as f32),
            });
            assert_eq!(frame.left, value as f32);
        }
        let playback = looper.process(StereoFrame {
            left: 0.0,
            right: 0.0,
        });
        assert_eq!(playback.left, 1.0);
        assert_eq!(playback.right, -1.0);
    }

    #[test]
    fn overdub_is_atomic_and_last_layer_can_be_undone() {
        let mut looper = Looper::new(4, 240.0, 1, false, false);
        for value in 1..=4 {
            looper.process(StereoFrame {
                left: value as f32,
                right: value as f32,
            });
        }
        looper.start_overdub();
        for _ in 0..4 {
            looper.process(StereoFrame {
                left: 10.0,
                right: 10.0,
            });
        }
        let layered = looper.process(StereoFrame {
            left: 0.0,
            right: 0.0,
        });
        assert_eq!(layered.left, 11.0);
        looper.undo_layer();
        let restored = looper.process(StereoFrame {
            left: 0.0,
            right: 0.0,
        });
        assert_eq!(restored.left, 2.0);
    }

    #[test]
    fn count_in_waits_one_bar_before_capture() {
        let mut looper = Looper::new(4, 240.0, 1, false, true);
        for _ in 0..3 {
            looper.process(StereoFrame {
                left: 1.0,
                right: 1.0,
            });
            assert!(looper.mode == LooperMode::CountIn);
        }
        looper.process(StereoFrame {
            left: 1.0,
            right: 1.0,
        });
        assert!(looper.mode == LooperMode::Capturing);
        assert_eq!(looper.position, 0);
    }

    #[test]
    fn metronome_click_is_generated_outside_the_loop_buffer() {
        let mut looper = Looper::new(48_000, 120.0, 1, true, false);
        looper.process(StereoFrame {
            left: 0.0,
            right: 0.0,
        });
        let click = looper.process(StereoFrame {
            left: 0.0,
            right: 0.0,
        });
        assert!(click.left.abs() > 0.001);
        assert_eq!(looper.frames[0].left, 0.0);
    }
}

#[cfg(test)]
mod recording_tests {
    use super::{create_writers, finalize_writers, write_record_frame, RecordFrame, StereoFrame};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn writes_synchronized_24_bit_dry_and_wet_files() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let wet_path = std::env::temp_dir().join(format!("signal-bloom-{unique}.wav"));
        let dry_path = std::env::temp_dir().join(format!("signal-bloom-{unique}-dry.wav"));
        let (wet_writer, dry_writer) = create_writers(&wet_path, 48_000).expect("create writers");
        let mut wet = Some(wet_writer);
        let mut dry = Some(dry_writer);
        for _ in 0..2 {
            write_record_frame(
                &mut wet,
                &mut dry,
                RecordFrame {
                    dry: 0.25,
                    wet: StereoFrame {
                        left: 0.5,
                        right: -0.5,
                    },
                },
            );
        }
        finalize_writers(&mut wet, &mut dry);

        let wet_reader = hound::WavReader::open(&wet_path).expect("wet wav");
        assert_eq!(wet_reader.spec().channels, 2);
        assert_eq!(wet_reader.spec().bits_per_sample, 24);
        assert_eq!(wet_reader.duration(), 2);
        let dry_reader = hound::WavReader::open(&dry_path).expect("dry wav");
        assert_eq!(dry_reader.spec().channels, 1);
        assert_eq!(dry_reader.spec().bits_per_sample, 24);
        assert_eq!(dry_reader.duration(), 2);

        fs::remove_file(wet_path).expect("remove wet fixture");
        fs::remove_file(dry_path).expect("remove dry fixture");
    }
}

#[cfg(test)]
mod metrics_tests {
    use super::update_atomic_max_f32;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn peak_metric_never_moves_backwards() {
        let peak = AtomicU32::new(0.1_f32.to_bits());
        update_atomic_max_f32(&peak, 0.7);
        update_atomic_max_f32(&peak, 0.3);
        assert_eq!(f32::from_bits(peak.load(Ordering::Relaxed)), 0.7);
    }
}

#[cfg(test)]
mod tuner_tests {
    use super::detect_pitch;
    use std::f32::consts::PI;

    #[test]
    fn detects_concert_a() {
        let sample_rate = 24_000.0;
        let samples = (0..2_048)
            .map(|index| (2.0 * PI * 440.0 * index as f32 / sample_rate).sin() * 0.2)
            .collect::<Vec<_>>();
        let (frequency, confidence) = detect_pitch(&samples, sample_rate);
        assert!((frequency - 440.0).abs() < 5.0, "{frequency}");
        assert!(confidence > 0.9, "{confidence}");
    }

    #[test]
    fn ignores_silence() {
        let (frequency, confidence) = detect_pitch(&[0.0; 2_048], 24_000.0);
        assert_eq!(frequency, 0.0);
        assert_eq!(confidence, 0.0);
    }
}

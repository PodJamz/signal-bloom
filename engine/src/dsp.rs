use std::f32::consts::PI;

pub const MAX_DELAY_SECONDS: usize = 2;

#[derive(Clone, Copy)]
pub struct StereoFrame {
    pub left: f32,
    pub right: f32,
}

impl StereoFrame {
    #[cfg(test)]
    pub const SILENCE: Self = Self {
        left: 0.0,
        right: 0.0,
    };

    pub fn finite_or_silence(self) -> Self {
        Self {
            left: if self.left.is_finite() {
                self.left
            } else {
                0.0
            },
            right: if self.right.is_finite() {
                self.right
            } else {
                0.0
            },
        }
    }
}

pub trait Processor: Send {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame;
    fn set_parameter(&mut self, id: &str, value: f32);
}

#[derive(Default)]
pub struct Smoothed {
    current: f32,
    target: f32,
    coefficient: f32,
}

impl Smoothed {
    pub fn new(value: f32, sample_rate: f32, milliseconds: f32) -> Self {
        Self {
            current: value,
            target: value,
            coefficient: (-1.0 / (sample_rate * milliseconds * 0.001).max(1.0)).exp(),
        }
    }

    pub fn set(&mut self, value: f32) {
        self.target = value;
    }

    pub fn next(&mut self) -> f32 {
        self.current = self.target + self.coefficient * (self.current - self.target);
        self.current
    }
}

pub struct Gain {
    gain: Smoothed,
}

impl Gain {
    pub fn new(sample_rate: f32, decibels: f32) -> Self {
        Self {
            gain: Smoothed::new(db_to_gain(decibels), sample_rate, 12.0),
        }
    }
}

impl Processor for Gain {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let gain = self.gain.next();
        StereoFrame {
            left: frame.left * gain,
            right: frame.right * gain,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        if id == "gain" || id == "level" {
            self.gain.set(db_to_gain(value));
        }
    }
}

pub struct SoftClip {
    drive: Smoothed,
    level: Smoothed,
    asymmetry: f32,
}

impl SoftClip {
    pub fn new(sample_rate: f32, drive: f32, asymmetry: f32) -> Self {
        Self {
            drive: Smoothed::new(1.0 + drive * 0.12, sample_rate, 18.0),
            level: Smoothed::new(0.7, sample_rate, 18.0),
            asymmetry,
        }
    }

    fn clip(&self, value: f32, drive: f32) -> f32 {
        let biased = value * drive + self.asymmetry;
        (biased.tanh() - self.asymmetry.tanh()) * 0.92
    }
}

impl Processor for SoftClip {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let drive = self.drive.next();
        let level = self.level.next();
        StereoFrame {
            left: self.clip(frame.left, drive) * level,
            right: self.clip(frame.right, drive) * level,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "drive" | "fuzz" | "gain" => self.drive.set(1.0 + value * 0.12),
            "level" => self.level.set(db_to_gain(value)),
            "master" => self.level.set(value.clamp(0.0, 100.0) / 100.0),
            _ => {}
        }
    }
}

pub struct OnePoleLowPass {
    coefficient: Smoothed,
    left: f32,
    right: f32,
    sample_rate: f32,
}

impl OnePoleLowPass {
    pub fn new(sample_rate: f32, cutoff: f32) -> Self {
        Self {
            coefficient: Smoothed::new(cutoff_coefficient(sample_rate, cutoff), sample_rate, 20.0),
            left: 0.0,
            right: 0.0,
            sample_rate,
        }
    }
}

impl Processor for OnePoleLowPass {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let coefficient = self.coefficient.next();
        self.left += coefficient * (frame.left - self.left);
        self.right += coefficient * (frame.right - self.right);
        StereoFrame {
            left: self.left,
            right: self.right,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        if id == "tone" {
            let cutoff = 900.0 + value.clamp(0.0, 100.0) * 105.0;
            self.coefficient
                .set(cutoff_coefficient(self.sample_rate, cutoff));
        }
    }
}

pub struct Gate {
    threshold: f32,
    envelope: f32,
    gain: f32,
    release: Smoothed,
    sample_rate: f32,
}

impl Gate {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            threshold: db_to_gain(-58.0),
            envelope: 0.0,
            gain: 1.0,
            release: Smoothed::new(120.0, sample_rate, 20.0),
            sample_rate,
        }
    }
}

impl Processor for Gate {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let level = frame.left.abs().max(frame.right.abs());
        let envelope_coefficient = if level > self.envelope {
            (-1.0 / (self.sample_rate * 0.002)).exp()
        } else {
            (-1.0 / (self.sample_rate * 0.04)).exp()
        };
        self.envelope = level + envelope_coefficient * (self.envelope - level);
        let target = if self.envelope >= self.threshold {
            1.0
        } else {
            0.0
        };
        let release_samples = self.sample_rate * self.release.next() * 0.001;
        let coefficient = if target > self.gain {
            (-1.0 / (self.sample_rate * 0.003)).exp()
        } else {
            (-1.0 / release_samples.max(1.0)).exp()
        };
        self.gain = target + coefficient * (self.gain - target);
        StereoFrame {
            left: frame.left * self.gain,
            right: frame.right * self.gain,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "threshold" => self.threshold = db_to_gain(value.clamp(-80.0, -20.0)),
            "release" => self.release.set(value.clamp(10.0, 500.0)),
            _ => {}
        }
    }
}

pub struct Compressor {
    envelope: f32,
    attack_ms: Smoothed,
    threshold: Smoothed,
    makeup: Smoothed,
    sample_rate: f32,
}

impl Compressor {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            envelope: 0.0,
            attack_ms: Smoothed::new(28.0, sample_rate, 20.0),
            threshold: Smoothed::new(db_to_gain(-22.0), sample_rate, 20.0),
            makeup: Smoothed::new(db_to_gain(1.0), sample_rate, 20.0),
            sample_rate,
        }
    }
}

impl Processor for Compressor {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let detector = frame.left.abs().max(frame.right.abs());
        let attack = (-1.0 / (self.sample_rate * self.attack_ms.next() * 0.001)).exp();
        let release = (-1.0 / (self.sample_rate * 0.12)).exp();
        let coefficient = if detector > self.envelope {
            attack
        } else {
            release
        };
        self.envelope = detector + coefficient * (self.envelope - detector);
        let threshold = self.threshold.next();
        let gain = if self.envelope > threshold {
            (threshold / self.envelope.max(1.0e-9)).powf(0.72)
        } else {
            1.0
        } * self.makeup.next();
        StereoFrame {
            left: frame.left * gain,
            right: frame.right * gain,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "sustain" => self
                .threshold
                .set(db_to_gain(-8.0 - value.clamp(0.0, 100.0) * 0.34)),
            "attack" => self.attack_ms.set(value.clamp(1.0, 100.0)),
            "level" => self.makeup.set(db_to_gain(value.clamp(-12.0, 12.0))),
            _ => {}
        }
    }
}

struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    x1: [f32; 2],
    x2: [f32; 2],
    y1: [f32; 2],
    y2: [f32; 2],
}

impl Biquad {
    fn peak(sample_rate: f32, frequency: f32, q: f32, gain_db: f32) -> Self {
        let a = 10.0_f32.powf(gain_db / 40.0);
        let omega = 2.0 * PI * frequency / sample_rate;
        let alpha = omega.sin() / (2.0 * q);
        let a0 = 1.0 + alpha / a;
        Self {
            b0: (1.0 + alpha * a) / a0,
            b1: -2.0 * omega.cos() / a0,
            b2: (1.0 - alpha * a) / a0,
            a1: -2.0 * omega.cos() / a0,
            a2: (1.0 - alpha / a) / a0,
            x1: [0.0; 2],
            x2: [0.0; 2],
            y1: [0.0; 2],
            y2: [0.0; 2],
        }
    }

    fn sample(&mut self, value: f32, channel: usize) -> f32 {
        let output = self.b0 * value + self.b1 * self.x1[channel] + self.b2 * self.x2[channel]
            - self.a1 * self.y1[channel]
            - self.a2 * self.y2[channel];
        self.x2[channel] = self.x1[channel];
        self.x1[channel] = value;
        self.y2[channel] = self.y1[channel];
        self.y1[channel] = output;
        output
    }
}

pub struct Equalizer {
    sample_rate: f32,
    gains: [f32; 4],
    bands: [Biquad; 4],
}

impl Equalizer {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            gains: [0.0; 4],
            bands: [120.0, 500.0, 1_800.0, 6_000.0]
                .map(|frequency| Biquad::peak(sample_rate, frequency, 0.8, 0.0)),
        }
    }

    fn rebuild(&mut self, index: usize, value: f32) {
        const FREQUENCIES: [f32; 4] = [120.0, 500.0, 1_800.0, 6_000.0];
        self.gains[index] = value.clamp(-12.0, 12.0);
        self.bands[index] =
            Biquad::peak(self.sample_rate, FREQUENCIES[index], 0.8, self.gains[index]);
    }
}

impl Processor for Equalizer {
    fn process(&mut self, mut frame: StereoFrame) -> StereoFrame {
        for band in &mut self.bands {
            frame.left = band.sample(frame.left, 0);
            frame.right = band.sample(frame.right, 1);
        }
        frame
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "low" => self.rebuild(0, value),
            "lowMid" => self.rebuild(1, value),
            "highMid" => self.rebuild(2, value),
            "high" => self.rebuild(3, value),
            _ => {}
        }
    }
}

pub struct Amp {
    preamp: SoftClip,
    tone: Equalizer,
    voice: u8,
}

impl Amp {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            preamp: SoftClip::new(sample_rate, 35.0, 0.04),
            tone: Equalizer::new(sample_rate),
            voice: 0,
        }
    }
}

impl Processor for Amp {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let (input_scale, output_scale) = match self.voice {
            1 => (1.22, 0.88),
            2 => (0.82, 1.06),
            3 => (1.68, 0.72),
            _ => (0.68, 1.1),
        };
        let driven = self.preamp.process(StereoFrame {
            left: frame.left * input_scale,
            right: frame.right * input_scale,
        });
        let toned = self.tone.process(driven);
        StereoFrame {
            left: toned.left * output_scale,
            right: toned.right * output_scale,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "gain" | "master" => self.preamp.set_parameter(id, value),
            "bass" => self.tone.set_parameter("low", (value - 50.0) * 0.18),
            "mid" => {
                self.tone.set_parameter("lowMid", (value - 50.0) * 0.16);
                self.tone.set_parameter("highMid", (value - 50.0) * 0.1);
            }
            "treble" => self.tone.set_parameter("high", (value - 50.0) * 0.18),
            "presence" => self.tone.set_parameter("high", (value - 50.0) * 0.22),
            "voice" => self.voice = value.round().clamp(0.0, 3.0) as u8,
            _ => {}
        }
    }
}

pub struct Cabinet {
    impulse: Vec<f32>,
    history: [Vec<f32>; 2],
    write: usize,
    highpass_input: [f32; 2],
    highpass_output: [f32; 2],
    highpass_coefficient: f32,
    sample_rate: f32,
    mic: Smoothed,
    room: Smoothed,
    room_delay: [Vec<f32>; 2],
    room_write: usize,
}

impl Cabinet {
    pub fn new(sample_rate: f32) -> Self {
        const TAPS: usize = 96;
        let mut impulse = vec![0.0; TAPS];
        for (index, tap) in impulse.iter_mut().enumerate() {
            let time = index as f32 / sample_rate;
            let window = 0.5 - 0.5 * (2.0 * PI * index as f32 / (TAPS - 1) as f32).cos();
            *tap = ((2.0 * PI * 1_150.0 * time).sin() * (-time * 7_800.0).exp()
                + 0.42 * (2.0 * PI * 3_250.0 * time).sin() * (-time * 11_000.0).exp())
                * window;
        }
        impulse[0] += 0.72;
        let normalization = impulse.iter().map(|tap| tap.abs()).sum::<f32>().max(1.0);
        for tap in &mut impulse {
            *tap /= normalization;
        }
        let room_size = (sample_rate * 0.029).max(2.0) as usize;
        Self {
            impulse,
            history: [vec![0.0; TAPS], vec![0.0; TAPS]],
            write: 0,
            highpass_input: [0.0; 2],
            highpass_output: [0.0; 2],
            highpass_coefficient: (-2.0 * PI * 75.0 / sample_rate).exp(),
            sample_rate,
            mic: Smoothed::new(0.44, sample_rate, 25.0),
            room: Smoothed::new(0.12, sample_rate, 35.0),
            room_delay: [vec![0.0; room_size], vec![0.0; room_size]],
            room_write: 0,
        }
    }
}

impl Processor for Cabinet {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let input = [frame.left, frame.right];
        let mut output = [0.0; 2];
        let mic = self.mic.next();
        let room = self.room.next();
        for channel in 0..2 {
            let highpassed = self.highpass_coefficient
                * (self.highpass_output[channel] + input[channel] - self.highpass_input[channel]);
            self.highpass_input[channel] = input[channel];
            self.highpass_output[channel] = highpassed;
            self.history[channel][self.write] = highpassed;
            let mut convolved = 0.0;
            for (offset, tap) in self.impulse.iter().enumerate() {
                let read = (self.write + self.impulse.len() - offset) % self.impulse.len();
                convolved += self.history[channel][read] * tap;
            }
            let close_mic = convolved * (0.92 + mic * 0.18) + highpassed * mic * 0.06;
            let reflected = self.room_delay[channel][self.room_write];
            self.room_delay[channel][self.room_write] = close_mic;
            output[channel] = close_mic * (1.0 - room * 0.24) + reflected * room * 0.24;
        }
        self.write = (self.write + 1) % self.impulse.len();
        self.room_write = (self.room_write + 1) % self.room_delay[0].len();
        StereoFrame {
            left: output[0],
            right: output[1],
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "mic" => self.mic.set(value.clamp(0.0, 100.0) / 100.0),
            "room" => self.room.set(value.clamp(0.0, 100.0) / 100.0),
            "lowCut" => {
                self.highpass_coefficient =
                    (-2.0 * PI * value.clamp(40.0, 180.0) / self.sample_rate).exp()
            }
            _ => {}
        }
    }
}

pub struct Chorus {
    left: Vec<f32>,
    right: Vec<f32>,
    write: usize,
    phase: f32,
    sample_rate: f32,
    rate: Smoothed,
    depth: Smoothed,
    mix: Smoothed,
}

impl Chorus {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            left: vec![0.0; (sample_rate * 0.05) as usize],
            right: vec![0.0; (sample_rate * 0.05) as usize],
            write: 0,
            phase: 0.0,
            sample_rate,
            rate: Smoothed::new(0.7, sample_rate, 30.0),
            depth: Smoothed::new(0.35, sample_rate, 30.0),
            mix: Smoothed::new(0.28, sample_rate, 30.0),
        }
    }
}

impl Processor for Chorus {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        self.phase = (self.phase + self.rate.next() / self.sample_rate) % 1.0;
        let depth = self.depth.next();
        let delay_l = (0.012 + 0.007 * depth * (2.0 * PI * self.phase).sin()) * self.sample_rate;
        let delay_r =
            (0.012 + 0.007 * depth * (2.0 * PI * (self.phase + 0.25)).sin()) * self.sample_rate;
        let read = |buffer: &[f32], delay: f32, write: usize| {
            let whole = delay.floor() as usize;
            let fraction = delay - whole as f32;
            let first = (write + buffer.len() - whole.min(buffer.len() - 1)) % buffer.len();
            let second = (first + buffer.len() - 1) % buffer.len();
            buffer[first] * (1.0 - fraction) + buffer[second] * fraction
        };
        let wet_l = read(&self.left, delay_l, self.write);
        let wet_r = read(&self.right, delay_r, self.write);
        self.left[self.write] = frame.left;
        self.right[self.write] = frame.right;
        self.write = (self.write + 1) % self.left.len();
        let mix = self.mix.next();
        StereoFrame {
            left: frame.left * (1.0 - mix) + wet_l * mix,
            right: frame.right * (1.0 - mix) + wet_r * mix,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "rate" => self.rate.set(value.clamp(0.05, 8.0)),
            "depth" => self.depth.set(value.clamp(0.0, 100.0) / 100.0),
            "mix" => self.mix.set(value.clamp(0.0, 100.0) / 100.0),
            _ => {}
        }
    }
}

pub struct Phaser {
    phase: f32,
    sample_rate: f32,
    rate: Smoothed,
    depth: Smoothed,
    feedback: Smoothed,
    states: [[f32; 4]; 2],
    previous: [f32; 2],
}

impl Phaser {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            phase: 0.0,
            sample_rate,
            rate: Smoothed::new(0.5, sample_rate, 30.0),
            depth: Smoothed::new(0.5, sample_rate, 30.0),
            feedback: Smoothed::new(0.35, sample_rate, 30.0),
            states: [[0.0; 4]; 2],
            previous: [0.0; 2],
        }
    }
}

impl Processor for Phaser {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        self.phase = (self.phase + self.rate.next() / self.sample_rate) % 1.0;
        let sweep =
            350.0 + (0.5 + 0.5 * (2.0 * PI * self.phase).sin()) * 1_600.0 * self.depth.next();
        let tangent = (PI * sweep / self.sample_rate).tan();
        let coefficient = ((1.0 - tangent) / (1.0 + tangent)).clamp(-0.98, 0.98);
        let mut output = [frame.left, frame.right];
        let feedback = self.feedback.next().clamp(0.0, 0.9);
        for channel in 0..2 {
            let dry = output[channel];
            output[channel] += self.previous[channel] * feedback;
            for stage in 0..4 {
                let next = -coefficient * output[channel] + self.states[channel][stage];
                self.states[channel][stage] = output[channel] + coefficient * next;
                output[channel] = next;
            }
            self.previous[channel] = output[channel];
            output[channel] = dry * 0.65 + output[channel] * 0.65;
        }
        StereoFrame {
            left: output[0],
            right: output[1],
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "rate" => self.rate.set(value.clamp(0.05, 10.0)),
            "depth" => self.depth.set(value.clamp(0.0, 100.0) / 100.0),
            "feedback" => self.feedback.set(value.clamp(0.0, 90.0) / 100.0),
            _ => {}
        }
    }
}

pub struct Delay {
    left: Vec<f32>,
    right: Vec<f32>,
    write: usize,
    sample_rate: f32,
    time_ms: Smoothed,
    feedback: Smoothed,
    mix: Smoothed,
}

impl Delay {
    pub fn new(sample_rate: f32) -> Self {
        let size = sample_rate as usize * MAX_DELAY_SECONDS;
        Self {
            left: vec![0.0; size],
            right: vec![0.0; size],
            write: 0,
            sample_rate,
            time_ms: Smoothed::new(430.0, sample_rate, 30.0),
            feedback: Smoothed::new(0.38, sample_rate, 20.0),
            mix: Smoothed::new(0.28, sample_rate, 20.0),
        }
    }
}

impl Processor for Delay {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let delay = ((self.time_ms.next() * 0.001 * self.sample_rate) as usize)
            .clamp(1, self.left.len() - 1);
        let read = (self.write + self.left.len() - delay) % self.left.len();
        let wet = StereoFrame {
            left: self.left[read],
            right: self.right[read],
        };
        let feedback = self.feedback.next().clamp(0.0, 0.92);
        self.left[self.write] = frame.left + wet.right * feedback;
        self.right[self.write] = frame.right + wet.left * feedback;
        self.write = (self.write + 1) % self.left.len();
        let mix = self.mix.next().clamp(0.0, 1.0);
        StereoFrame {
            left: frame.left * (1.0 - mix) + wet.left * mix,
            right: frame.right * (1.0 - mix) + wet.right * mix,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "time" => self.time_ms.set(value.clamp(30.0, 1200.0)),
            "feedback" => self.feedback.set(value.clamp(0.0, 92.0) / 100.0),
            "mix" => self.mix.set(value.clamp(0.0, 100.0) / 100.0),
            _ => {}
        }
    }
}

pub struct Reverb {
    combs: [Vec<f32>; 4],
    indices: [usize; 4],
    feedback: Smoothed,
    mix: Smoothed,
}

impl Reverb {
    pub fn new(sample_rate: f32) -> Self {
        let scale = sample_rate / 48_000.0;
        let lengths = [1557, 1617, 1491, 1422].map(|length| (length as f32 * scale) as usize);
        Self {
            combs: lengths.map(|length| vec![0.0; length.max(2)]),
            indices: [0; 4],
            feedback: Smoothed::new(0.76, sample_rate, 40.0),
            mix: Smoothed::new(0.24, sample_rate, 30.0),
        }
    }
}

impl Processor for Reverb {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let input = (frame.left + frame.right) * 0.35;
        let feedback = self.feedback.next();
        let mut wet_left = 0.0;
        let mut wet_right = 0.0;
        for index in 0..self.combs.len() {
            let output = self.combs[index][self.indices[index]];
            self.combs[index][self.indices[index]] = input + output * feedback;
            self.indices[index] = (self.indices[index] + 1) % self.combs[index].len();
            if index % 2 == 0 {
                wet_left += output;
            } else {
                wet_right += output;
            }
        }
        let mix = self.mix.next();
        StereoFrame {
            left: frame.left * (1.0 - mix) + wet_left * mix * 0.5,
            right: frame.right * (1.0 - mix) + wet_right * mix * 0.5,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "decay" => self.feedback.set((0.55 + value * 0.035).clamp(0.55, 0.94)),
            "mix" => self.mix.set(value.clamp(0.0, 100.0) / 100.0),
            _ => {}
        }
    }
}

pub struct Tremolo {
    phase: f32,
    sample_rate: f32,
    rate: Smoothed,
    depth: Smoothed,
}

impl Tremolo {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            phase: 0.0,
            sample_rate,
            rate: Smoothed::new(4.0, sample_rate, 30.0),
            depth: Smoothed::new(0.45, sample_rate, 30.0),
        }
    }
}

impl Processor for Tremolo {
    fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        self.phase = (self.phase + self.rate.next() / self.sample_rate) % 1.0;
        let depth = self.depth.next();
        let gain = 1.0 - depth * (0.5 + 0.5 * (self.phase * 2.0 * PI).sin());
        StereoFrame {
            left: frame.left * gain,
            right: frame.right * gain,
        }
    }

    fn set_parameter(&mut self, id: &str, value: f32) {
        match id {
            "rate" => self.rate.set(value.clamp(0.2, 14.0)),
            "depth" => self.depth.set(value.clamp(0.0, 100.0) / 100.0),
            _ => {}
        }
    }
}

pub struct Limiter {
    gain: f32,
}

impl Limiter {
    pub fn new() -> Self {
        Self { gain: 1.0 }
    }

    pub fn process(&mut self, frame: StereoFrame) -> StereoFrame {
        let peak = frame.left.abs().max(frame.right.abs());
        let target = if peak > 0.98 { 0.98 / peak } else { 1.0 };
        self.gain = if target < self.gain {
            target
        } else {
            self.gain * 0.9995 + target * 0.0005
        };
        StereoFrame {
            left: frame.left * self.gain,
            right: frame.right * self.gain,
        }
        .finite_or_silence()
    }
}

fn db_to_gain(db: f32) -> f32 {
    10.0_f32.powf(db / 20.0)
}
fn cutoff_coefficient(sample_rate: f32, cutoff: f32) -> f32 {
    1.0 - (-2.0 * PI * cutoff.clamp(20.0, sample_rate * 0.45) / sample_rate).exp()
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx::assert_abs_diff_eq;

    #[test]
    fn silence_remains_silent_through_processors() {
        let mut processors: Vec<Box<dyn Processor>> = vec![
            Box::new(Gate::new(48_000.0)),
            Box::new(Compressor::new(48_000.0)),
            Box::new(SoftClip::new(48_000.0, 50.0, 0.08)),
            Box::new(Equalizer::new(48_000.0)),
            Box::new(Amp::new(48_000.0)),
            Box::new(Cabinet::new(48_000.0)),
            Box::new(Chorus::new(48_000.0)),
            Box::new(Phaser::new(48_000.0)),
            Box::new(Tremolo::new(48_000.0)),
            Box::new(Delay::new(48_000.0)),
            Box::new(Reverb::new(48_000.0)),
        ];
        let mut frame = StereoFrame::SILENCE;
        for processor in &mut processors {
            frame = processor.process(frame);
        }
        assert_abs_diff_eq!(frame.left, 0.0);
        assert_abs_diff_eq!(frame.right, 0.0);
    }

    #[test]
    fn limiter_rejects_non_finite_and_bounds_spikes() {
        let mut limiter = Limiter::new();
        let invalid = limiter.process(StereoFrame {
            left: f32::NAN,
            right: f32::INFINITY,
        });
        assert_eq!(invalid.left, 0.0);
        assert_eq!(invalid.right, 0.0);
        let loud = limiter.process(StereoFrame {
            left: 4.0,
            right: -2.0,
        });
        assert!(loud.left.abs() <= 0.981);
        assert!(loud.right.abs() <= 0.981);
    }

    #[test]
    fn smoothing_converges_without_step() {
        let mut value = Smoothed::new(0.0, 48_000.0, 10.0);
        value.set(1.0);
        let first = value.next();
        assert!(first > 0.0 && first < 0.01);
        for _ in 0..10_000 {
            value.next();
        }
        assert_abs_diff_eq!(value.next(), 1.0, epsilon = 0.0001);
    }

    #[test]
    fn cabinet_impulse_response_is_finite_and_bounded() {
        let mut cabinet = Cabinet::new(48_000.0);
        let mut energy = 0.0;
        let mut peak = 0.0_f32;
        for index in 0..4_096 {
            let input = if index == 0 { 0.5 } else { 0.0 };
            let frame = cabinet.process(StereoFrame {
                left: input,
                right: input,
            });
            assert!(frame.left.is_finite() && frame.right.is_finite());
            peak = peak.max(frame.left.abs()).max(frame.right.abs());
            energy += frame.left * frame.left + frame.right * frame.right;
        }
        assert!(energy > 0.001);
        assert!(peak <= 0.6, "{peak}");
    }
}

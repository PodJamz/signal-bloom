use serde::Deserialize;
use std::collections::HashMap;

use crate::dsp::{
    Amp, Cabinet, Chorus, Compressor, Delay, Equalizer, Gain, Gate, Limiter, OnePoleLowPass,
    Phaser, Processor, Reverb, SoftClip, StereoFrame, Tremolo,
};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RigState {
    pub input_gain: f32,
    pub output_gain: f32,
    pub global_bypass: bool,
    pub chain: Vec<EffectInstance>,
}

#[derive(Clone, Deserialize)]
pub struct EffectInstance {
    #[serde(rename = "type")]
    pub effect_type: String,
    pub bypassed: bool,
    pub parameters: HashMap<String, f32>,
}

struct Node {
    bypassed: bool,
    processor: Box<dyn Processor>,
}

pub struct Graph {
    input: Gain,
    output: Gain,
    nodes: Vec<Node>,
    limiter: Limiter,
    global_bypass: bool,
}

impl Graph {
    pub fn from_rig(rig: &RigState, sample_rate: f32) -> Self {
        let mut nodes = Vec::with_capacity(rig.chain.len());
        for effect in &rig.chain {
            let mut processor: Box<dyn Processor> = match effect.effect_type.as_str() {
                "gate" => Box::new(Gate::new(sample_rate)),
                "compressor" => Box::new(Compressor::new(sample_rate)),
                "boost" => Box::new(Gain::new(sample_rate, 5.0)),
                "overdrive" => Box::new(SoftClip::new(sample_rate, 40.0, 0.08)),
                "fuzz" => Box::new(SoftClip::new(sample_rate, 70.0, 0.16)),
                "eq" => Box::new(Equalizer::new(sample_rate)),
                "amp" => Box::new(Amp::new(sample_rate)),
                "cabinet" => Box::new(Cabinet::new(sample_rate)),
                "chorus" => Box::new(Chorus::new(sample_rate)),
                "phaser" => Box::new(Phaser::new(sample_rate)),
                "delay" => Box::new(Delay::new(sample_rate)),
                "reverb" => Box::new(Reverb::new(sample_rate)),
                "tremolo" => Box::new(Tremolo::new(sample_rate)),
                _ => Box::new(OnePoleLowPass::new(sample_rate, 18_000.0)),
            };
            for (id, value) in &effect.parameters {
                processor.set_parameter(id, *value);
            }
            nodes.push(Node {
                bypassed: effect.bypassed,
                processor,
            });
        }
        Self {
            input: Gain::new(sample_rate, rig.input_gain),
            output: Gain::new(sample_rate, rig.output_gain),
            nodes,
            limiter: Limiter::new(),
            global_bypass: rig.global_bypass,
        }
    }

    #[inline]
    pub fn process(&mut self, input: StereoFrame) -> StereoFrame {
        if self.global_bypass {
            return self.limiter.process(input);
        }
        let mut frame = self.input.process(input);
        for node in &mut self.nodes {
            if !node.bypassed {
                frame = node.processor.process(frame);
            }
        }
        self.limiter.process(self.output.process(frame))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    #[test]
    fn full_effect_library_remains_finite_and_limited() {
        let types = [
            "gate",
            "compressor",
            "boost",
            "overdrive",
            "fuzz",
            "eq",
            "amp",
            "cabinet",
            "chorus",
            "phaser",
            "tremolo",
            "delay",
            "reverb",
        ];
        let rig = RigState {
            input_gain: 0.0,
            output_gain: -3.0,
            global_bypass: false,
            chain: types
                .iter()
                .map(|effect_type| EffectInstance {
                    effect_type: (*effect_type).to_string(),
                    bypassed: false,
                    parameters: HashMap::new(),
                })
                .collect(),
        };
        let mut graph = Graph::from_rig(&rig, 48_000.0);
        let mut peak = 0.0_f32;
        for index in 0..48_000 {
            let input = (2.0 * PI * 110.0 * index as f32 / 48_000.0).sin() * 0.25;
            let output = graph.process(StereoFrame {
                left: input,
                right: -input,
            });
            assert!(output.left.is_finite() && output.right.is_finite());
            peak = peak.max(output.left.abs()).max(output.right.abs());
        }
        assert!(peak <= 0.981, "{peak}");
    }

    #[test]
    fn global_bypass_preserves_stereo_below_the_safety_ceiling() {
        let mut graph = Graph::from_rig(
            &RigState {
                input_gain: 12.0,
                output_gain: 12.0,
                global_bypass: true,
                chain: vec![],
            },
            48_000.0,
        );
        let output = graph.process(StereoFrame {
            left: 0.25,
            right: -0.2,
        });
        assert!((output.left - 0.25).abs() < 1.0e-6);
        assert!((output.right + 0.2).abs() < 1.0e-6);
    }
}

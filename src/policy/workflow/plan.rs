//! Compile source-index dependencies to the bounded, expanded DAG. Source
//! strings and operation IDs belong to the calling adapter. It must check
//! generated names for collisions before it asks for an execution.
use super::{Error, Node, Status, Workflow};

pub const MAX_REVISION: u64 = (1 << 53) - 1;

#[derive(Default)]
pub struct Step {
    pub parents: Vec<usize>,
    pub condition: Option<(usize, Status)>,
    pub repeat: Option<usize>,
    pub cost: Option<u64>,
    pub manual: bool,
}

#[derive(Clone, Copy, Default)]
pub struct Limits {
    pub steps: Option<u64>,
    pub cost: Option<u64>,
    pub deadline_ms: Option<u64>,
}

pub struct Plan {
    pub(super) graph: Workflow,
    pub(super) limits: Limits,
    pub(super) prefix: usize,
    // Expanded index -> (declaration, one-based iteration).
    origins: Vec<(usize, usize)>,
}

impl Plan {
    /// For extension the adapter must first verify the identity and plan
    /// hash of the successful prefix under these same inherited limits.
    pub fn compile(steps: Vec<Step>, limits: Limits, prefix: usize) -> Result<Self, Error> {
        let invalid = Error::InvalidPlan;
        if !(1..=512).contains(&steps.len())
            || prefix >= steps.len()
            || (prefix > 0 && limits.steps.is_none_or(|n| n < steps.len() as u64))
            || [limits.steps, limits.cost, limits.deadline_ms]
                .into_iter()
                .flatten()
                .any(|v| v > MAX_REVISION)
        {
            return Err(invalid);
        }
        let mut last = Vec::with_capacity(steps.len());
        let mut origins = Vec::with_capacity(steps.len());
        let mut edges = 0;
        let mut cost = 0u64;
        for (source, step) in steps.iter().enumerate() {
            let repeat = step.repeat.unwrap_or(1);
            if !(1..=512 - origins.len()).contains(&repeat)
                || step.parents.len() > 8192
                || (limits.cost.is_some() && step.cost.is_none())
                || step
                    .condition
                    .is_some_and(|(p, _)| !step.parents.contains(&p))
                || (prefix > 0
                    && (step.manual
                        || step.condition.is_some()
                        || step.repeat.is_some()
                        || (source < prefix && step.parents.iter().any(|&p| p >= prefix))
                        || (source >= prefix && step.parents.is_empty())))
            {
                return Err(invalid);
            }
            cost = cost.saturating_add(step.cost.unwrap_or(0).saturating_mul(repeat as u64));
            edges += repeat * step.parents.len() + repeat - 1;
            if cost > MAX_REVISION || edges > 8192 {
                return Err(invalid);
            }
            origins.extend((1..=repeat).map(|iteration| (source, iteration)));
            last.push(origins.len() - 1);
        }
        let mut nodes = Vec::with_capacity(origins.len());
        for &(source, iteration) in &origins {
            let step = &steps[source];
            let mut node = Node {
                manual: step.manual,
                cost: step.cost.unwrap_or(0),
                ..Node::default()
            };
            for &parent in &step.parents {
                let gate = step.condition.filter(|&(p, _)| p == parent).map(|(_, s)| s);
                node.dependencies
                    .push((*last.get(parent).ok_or(invalid)?, gate));
            }
            if iteration > 1 {
                node.dependencies.push((nodes.len() - 1, None));
            }
            nodes.push(node);
        }
        let graph = Workflow::new(
            nodes,
            limits.steps.unwrap_or(512),
            limits.cost.unwrap_or(MAX_REVISION),
        )?;
        Ok(Self {
            graph,
            limits,
            prefix,
            origins,
        })
    }

    pub fn order(&self) -> &[usize] {
        self.graph.order()
    }
    pub fn origin(&self, index: usize) -> (usize, usize) {
        self.origins[index]
    }
    pub fn parents(&self, index: usize) -> &[(usize, Option<Status>)] {
        &self.graph.nodes[index].dependencies
    }
}

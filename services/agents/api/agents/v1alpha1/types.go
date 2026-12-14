// +kubebuilder:object:generate=true

package v1alpha1

import (
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
)

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Provider",type=string,JSONPath=`.spec.providerRef.name`
type Agent struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   AgentSpec   `json:"spec"`
	Status AgentStatus `json:"status,omitempty"`
}

type AgentSpec struct {
	ProviderRef LocalRef `json:"providerRef"`
	// +kubebuilder:pruning:PreserveUnknownFields
	Config    map[string]apiextensionsv1.JSON `json:"config,omitempty"`
	Env       []AgentEnvVar                   `json:"env,omitempty"`
	Security  *AgentSecurity                  `json:"security,omitempty"`
	MemoryRef *LocalRef                       `json:"memoryRef,omitempty"`
	VcsRef    *LocalRef                       `json:"vcsRef,omitempty"`
	Defaults  *AgentRunDefaults               `json:"defaults,omitempty"`
}

type AgentEnvVar struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type AgentSecurity struct {
	AllowedServiceAccounts               []string `json:"allowedServiceAccounts,omitempty"`
	AllowedSecrets                       []string `json:"allowedSecrets,omitempty"`
	AllowedImplementationSourceProviders []string `json:"allowedImplementationSourceProviders,omitempty"`
}

// +kubebuilder:validation:XValidation:rule="!(has(self.systemPrompt) && has(self.systemPromptRef))",message="Only one of systemPrompt or systemPromptRef may be set"
type AgentRunDefaults struct {
	// +kubebuilder:validation:Minimum=0
	TimeoutSeconds int32 `json:"timeoutSeconds,omitempty"`
	// +kubebuilder:validation:Minimum=0
	RetryLimit int32 `json:"retryLimit,omitempty"`
	// +kubebuilder:validation:MaxLength=16384
	SystemPrompt    string           `json:"systemPrompt,omitempty"`
	SystemPromptRef *SystemPromptRef `json:"systemPromptRef,omitempty"`
}

type AgentStatus struct {
	Conditions         []metav1.Condition `json:"conditions,omitempty"`
	UpdatedAt          *metav1.Time       `json:"updatedAt,omitempty"`
	ObservedGeneration int64              `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
type AgentList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Agent `json:"items"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Agent",type=string,JSONPath=`.spec.agentRef.name`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:printcolumn:name="Job",type=string,JSONPath=`.status.runtimeRef.name`,description="Backing Job name or other runtime reference"
// +kubebuilder:printcolumn:name="Head",type=string,JSONPath=`.status.vcs.headBranch`
// +kubebuilder:printcolumn:name="Blocked",type=string,JSONPath=`.status.conditions[?(@.type=="Blocked")].reason`
// +kubebuilder:printcolumn:name="Succeeded",type=string,JSONPath=`.status.conditions[?(@.type=="Succeeded")].status`,priority=1
// +kubebuilder:printcolumn:name="Reason",type=string,JSONPath=`.status.conditions[?(@.type=="Succeeded")].reason`,priority=1
// +kubebuilder:printcolumn:name="StartTime",type=date,JSONPath=`.status.startedAt`,priority=1
// +kubebuilder:printcolumn:name="CompletionTime",type=date,JSONPath=`.status.finishedAt`,priority=1
// +kubebuilder:printcolumn:name="Runtime",type=string,JSONPath=`.spec.runtime.type`,priority=1
type AgentRun struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   AgentRunSpec   `json:"spec"`
	Status AgentRunStatus `json:"status,omitempty"`
}

// +kubebuilder:validation:XValidation:rule="has(self.implementationSpecRef) || has(self.implementation)",message="spec.implementationSpecRef or spec.implementation is required"
// +kubebuilder:validation:XValidation:rule="!(has(self.systemPrompt) && has(self.systemPromptRef))",message="Only one of spec.systemPrompt or spec.systemPromptRef may be set"
// +kubebuilder:validation:XValidation:rule="!has(self.systemPrompt) && !has(self.systemPromptRef)",message="AgentRun-level systemPrompt/systemPromptRef overrides are not allowed; configure Agent.spec.defaults instead"
// +kubebuilder:validation:XValidation:rule="!has(self.parameters) || !('prompt' in self.parameters)",message="spec.parameters.prompt is not allowed; use ImplementationSpec.spec.text"
type AgentRunSpec struct {
	AgentRef              LocalRef              `json:"agentRef"`
	ImplementationSpecRef *LocalRef             `json:"implementationSpecRef,omitempty"`
	Implementation        *InlineImplementation `json:"implementation,omitempty"`
	Goal                  *GoalSpec             `json:"goal,omitempty"`
	Runtime               RuntimeSpec           `json:"runtime"`
	Workflow              *WorkflowSpec         `json:"workflow,omitempty"`
	Workload              *WorkloadSpec         `json:"workload,omitempty"`
	// +kubebuilder:validation:MaxProperties=100
	Parameters map[string]string `json:"parameters,omitempty"`
	Secrets    []string          `json:"secrets,omitempty"`
	// +kubebuilder:validation:MaxLength=16384
	SystemPrompt    string           `json:"systemPrompt,omitempty"`
	SystemPromptRef *SystemPromptRef `json:"systemPromptRef,omitempty"`
	MemoryRef       *LocalRef        `json:"memoryRef,omitempty"`
	VcsRef          *LocalRef        `json:"vcsRef,omitempty"`
	VcsPolicy       *VcsPolicy       `json:"vcsPolicy,omitempty"`
	IdempotencyKey  string           `json:"idempotencyKey,omitempty"`
	// +kubebuilder:validation:Minimum=0
	TTLSecondsAfterFinished *int32 `json:"ttlSecondsAfterFinished,omitempty"`
}

type GoalSpec struct {
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=8192
	Objective string `json:"objective"`
	// +kubebuilder:validation:Minimum=1
	TokenBudget *int64 `json:"tokenBudget,omitempty"`
}

type InlineImplementation struct {
	Inline ImplementationSpecFields `json:"inline"`
}

type RuntimeSpec struct {
	// +kubebuilder:validation:Enum=workflow;job;temporal;custom
	Type string `json:"type"`
	// +kubebuilder:pruning:PreserveUnknownFields
	Config map[string]apiextensionsv1.JSON `json:"config,omitempty"`
}

type WorkflowSpec struct {
	Steps []WorkflowStep `json:"steps"`
}

type WorkflowStep struct {
	Name                  string                `json:"name"`
	ImplementationSpecRef *LocalRef             `json:"implementationSpecRef,omitempty"`
	Implementation        *InlineImplementation `json:"implementation,omitempty"`
	// +kubebuilder:validation:MaxProperties=100
	// +kubebuilder:validation:XValidation:rule="!('prompt' in self)",message="workflow step parameters.prompt is not allowed; use ImplementationSpec.spec.text"
	Parameters          map[string]string `json:"parameters,omitempty"`
	Workload            *WorkloadSpec     `json:"workload,omitempty"`
	Retries             int32             `json:"retries,omitempty"`
	RetryBackoffSeconds int32             `json:"retryBackoffSeconds,omitempty"`
	// +kubebuilder:validation:Minimum=0
	TimeoutSeconds int32             `json:"timeoutSeconds,omitempty"`
	Loop           *WorkflowLoopSpec `json:"loop,omitempty"`
}

type WorkflowLoopSpec struct {
	// +kubebuilder:validation:Minimum=1
	MaxIterations int32                      `json:"maxIterations"`
	Condition     *WorkflowLoopConditionSpec `json:"condition,omitempty"`
	State         *WorkflowLoopStateSpec     `json:"state,omitempty"`
}

type WorkflowLoopConditionSpec struct {
	// +kubebuilder:validation:Enum=cel
	Type       string                           `json:"type,omitempty"`
	Expression string                           `json:"expression,omitempty"`
	Source     *WorkflowLoopConditionSourceSpec `json:"source,omitempty"`
}

type WorkflowLoopConditionSourceSpec struct {
	// +kubebuilder:validation:Enum=file
	Type string `json:"type,omitempty"`
	Path string `json:"path,omitempty"`
	// +kubebuilder:validation:Enum=stop;fail
	OnMissing string `json:"onMissing,omitempty"`
	// +kubebuilder:validation:Enum=stop;fail
	OnInvalid string `json:"onInvalid,omitempty"`
}

type WorkflowLoopStateSpec struct {
	Required bool `json:"required,omitempty"`
	// +kubebuilder:validation:MaxItems=20
	VolumeNames []string `json:"volumeNames,omitempty"`
}

type WorkloadSpec struct {
	Image     string             `json:"image,omitempty"`
	Resources *WorkloadResources `json:"resources,omitempty"`
	Volumes   []WorkloadVolume   `json:"volumes,omitempty"`
}

type WorkloadResources struct {
	Requests map[string]string `json:"requests,omitempty"`
	Limits   map[string]string `json:"limits,omitempty"`
}

type WorkloadVolume struct {
	// +kubebuilder:validation:Enum=emptyDir;pvc;secret
	Type       string `json:"type"`
	Name       string `json:"name"`
	MountPath  string `json:"mountPath"`
	ReadOnly   bool   `json:"readOnly,omitempty"`
	ClaimName  string `json:"claimName,omitempty"`
	SecretName string `json:"secretName,omitempty"`
	SizeLimit  string `json:"sizeLimit,omitempty"`
	Medium     string `json:"medium,omitempty"`
}

type AgentRunStatus struct {
	Phase   string `json:"phase,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
	// +kubebuilder:pruning:PreserveUnknownFields
	RuntimeRef map[string]apiextensionsv1.JSON `json:"runtimeRef,omitempty"`
	// Runner carries the normalized terminal status emitted by the runner harness.
	// +kubebuilder:pruning:PreserveUnknownFields
	Runner     map[string]apiextensionsv1.JSON `json:"runner,omitempty"`
	Workflow   *WorkflowStatus                 `json:"workflow,omitempty"`
	StartedAt  *metav1.Time                    `json:"startedAt,omitempty"`
	FinishedAt *metav1.Time                    `json:"finishedAt,omitempty"`
	UpdatedAt  *metav1.Time                    `json:"updatedAt,omitempty"`
	// +kubebuilder:validation:MaxItems=50
	Artifacts          []Artifact              `json:"artifacts,omitempty"`
	Vcs                *AgentRunVcsStatus      `json:"vcs,omitempty"`
	SystemPromptHash   string                  `json:"systemPromptHash,omitempty"`
	SpecHash           string                  `json:"specHash,omitempty"`
	Conditions         []metav1.Condition      `json:"conditions,omitempty"`
	ObservedGeneration int64                   `json:"observedGeneration,omitempty"`
	Contract           *AgentRunContractStatus `json:"contract,omitempty"`
}

type VcsPolicy struct {
	Required bool `json:"required,omitempty"`
	// +kubebuilder:validation:Enum=read-write;read-only;none
	Mode string `json:"mode,omitempty"`
}

type AgentRunContractStatus struct {
	RequiredKeys []string `json:"requiredKeys,omitempty"`
	MissingKeys  []string `json:"missingKeys,omitempty"`
}

type AgentRunVcsStatus struct {
	Provider   string `json:"provider,omitempty"`
	Repository string `json:"repository,omitempty"`
	BaseBranch string `json:"baseBranch,omitempty"`
	HeadBranch string `json:"headBranch,omitempty"`
	// +kubebuilder:validation:Enum=read-write;read-only;none
	Mode string `json:"mode,omitempty"`
}

type WorkflowStatus struct {
	Phase              string               `json:"phase,omitempty"`
	LastTransitionTime *metav1.Time         `json:"lastTransitionTime,omitempty"`
	Steps              []WorkflowStepStatus `json:"steps,omitempty"`
}

type WorkflowStepStatus struct {
	Name       string       `json:"name,omitempty"`
	Phase      string       `json:"phase,omitempty"`
	Attempt    int32        `json:"attempt,omitempty"`
	StartedAt  *metav1.Time `json:"startedAt,omitempty"`
	FinishedAt *metav1.Time `json:"finishedAt,omitempty"`
	// JobObservedAt is the time the controller first observed the Job backing this step.
	// This must be part of the CRD schema so it is not pruned from status updates.
	JobObservedAt      *metav1.Time        `json:"jobObservedAt,omitempty"`
	LastTransitionTime *metav1.Time        `json:"lastTransitionTime,omitempty"`
	Message            string              `json:"message,omitempty"`
	NextRetryAt        *metav1.Time        `json:"nextRetryAt,omitempty"`
	JobRef             *JobRef             `json:"jobRef,omitempty"`
	Loop               *WorkflowLoopStatus `json:"loop,omitempty"`
}

type WorkflowLoopStatus struct {
	CurrentIteration    int32  `json:"currentIteration,omitempty"`
	CompletedIterations int32  `json:"completedIterations,omitempty"`
	MaxIterations       int32  `json:"maxIterations,omitempty"`
	StopReason          string `json:"stopReason,omitempty"`
	RetainedIterations  int32  `json:"retainedIterations,omitempty"`
	PrunedIterations    int32  `json:"prunedIterations,omitempty"`
	// +kubebuilder:pruning:PreserveUnknownFields
	LastControl map[string]apiextensionsv1.JSON `json:"lastControl,omitempty"`
	Iterations  []WorkflowLoopIterationStatus   `json:"iterations,omitempty"`
}

type WorkflowLoopIterationStatus struct {
	Index      int32        `json:"index,omitempty"`
	Phase      string       `json:"phase,omitempty"`
	Attempts   int32        `json:"attempts,omitempty"`
	StartedAt  *metav1.Time `json:"startedAt,omitempty"`
	FinishedAt *metav1.Time `json:"finishedAt,omitempty"`
	Message    string       `json:"message,omitempty"`
	JobRef     *JobRef      `json:"jobRef,omitempty"`
}

type JobRef struct {
	Name      string `json:"name,omitempty"`
	Namespace string `json:"namespace,omitempty"`
	Uid       string `json:"uid,omitempty"`
}

// +kubebuilder:object:root=true
type AgentRunList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []AgentRun `json:"items"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
type AgentProvider struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   AgentProviderSpec   `json:"spec"`
	Status AgentProviderStatus `json:"status,omitempty"`
}

type AgentProviderSpec struct {
	Binary          string                   `json:"binary"`
	ArgsTemplate    []string                 `json:"argsTemplate,omitempty"`
	EnvTemplate     map[string]string        `json:"envTemplate,omitempty"`
	SecretEnv       []SecretEnvVar           `json:"secretEnv,omitempty"`
	InputFiles      []InputFile              `json:"inputFiles,omitempty"`
	OutputArtifacts []Artifact               `json:"outputArtifacts,omitempty"`
	Health          *AgentProviderHealthSpec `json:"health,omitempty"`
	// Authorization configures provider-neutral authorization enforced by Ofz and Kubernetes admission.
	Authorization *AgentProviderAuthorizationSpec `json:"authorization,omitempty"`
	// Workload contains provider-owned defaults for AgentRuns that use this provider.
	Workload *AgentProviderWorkloadSpec `json:"workload,omitempty"`
	// Adapter is the normalized runner contract consumed by agents-codex-runner.
	// Existing binary/argsTemplate/envTemplate fields remain valid for exec-style providers.
	// +kubebuilder:pruning:PreserveUnknownFields
	Adapter map[string]apiextensionsv1.JSON `json:"adapter,omitempty"`
}

// +kubebuilder:validation:XValidation:rule="self.mode != 'ofz' || (has(self.account) && self.account != '')",message="Ofz-authorized providers require spec.authorization.account"
type AgentProviderAuthorizationSpec struct {
	// Mode selects provider authorization enforcement: "none" (namespace RBAC only) or "ofz".
	// +kubebuilder:validation:Enum=none;ofz
	Mode string `json:"mode"`
	// ResourceID identifies the Ofz agents_provider object (defaults to "<namespace>/<provider>").
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=256
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9/_|=+-]{1,256}$`
	ResourceID string `json:"resourceId,omitempty"`
	// Account binds grants and leases to a specific provider subscription or account identifier.
	// +kubebuilder:validation:MaxLength=256
	Account string `json:"account,omitempty"`
	// AllowSwarmDelegation permits authorized owners to delegate this provider to Swarm members via Ofz leases.
	AllowSwarmDelegation *bool `json:"allowSwarmDelegation,omitempty"`
	// RequireJobRuntime restricts execution of this provider to isolated Job-backed AgentRuns.
	RequireJobRuntime *bool `json:"requireJobRuntime,omitempty"`
	// ProtectedVolumes lists additional PVC names whose mounts, copies, and snapshots are restricted to authorized principals.
	// +kubebuilder:validation:MaxItems=16
	ProtectedVolumes []string `json:"protectedVolumes,omitempty"`
}

type AgentProviderWorkloadSpec struct {
	// Image is the default runner image for AgentRuns that omit spec.workload.image.
	Image string `json:"image,omitempty"`
	// Resources are provider-owned default resource requirements for AgentRun Jobs.
	Resources *WorkloadResources `json:"resources,omitempty"`
	// Volumes mount provider-owned persistent volume claims into AgentRun Jobs.
	// +kubebuilder:validation:MaxItems=16
	// +kubebuilder:validation:XValidation:rule="self.all(volume, volume.type == 'pvc' && has(volume.claimName) && volume.claimName != '')",message="Provider volumes must reference persistent volume claims"
	Volumes []WorkloadVolume `json:"volumes,omitempty"`
	// ServiceAccountName is the provider-owned default service account for AgentRun Jobs.
	ServiceAccountName string `json:"serviceAccountName,omitempty"`
	// AutomountServiceAccountToken controls the Kubernetes API token when the Job uses
	// ServiceAccountName. Without an override, projecting a separate token disables automount.
	AutomountServiceAccountToken *bool `json:"automountServiceAccountToken,omitempty"`
	// ServiceAccountToken projects a short-lived, audience-bound token into runner Jobs.
	ServiceAccountToken *AgentProviderServiceAccountTokenSpec `json:"serviceAccountToken,omitempty"`
	// AdditionalServiceAccountTokens project other audiences at distinct mount paths.
	// +kubebuilder:validation:MaxItems=8
	AdditionalServiceAccountTokens []AgentProviderServiceAccountTokenSpec `json:"additionalServiceAccountTokens,omitempty"`
}

type AgentProviderServiceAccountTokenSpec struct {
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	Audience string `json:"audience"`
	// +kubebuilder:validation:Minimum=600
	// +kubebuilder:validation:Maximum=3600
	ExpirationSeconds int64 `json:"expirationSeconds"`
	// +kubebuilder:validation:MinLength=2
	// +kubebuilder:validation:MaxLength=1024
	// +kubebuilder:validation:Pattern=`^/`
	MountPath string `json:"mountPath"`
}

type AgentProviderHealthSpec struct {
	// CapacityFailurePolicy controls ProviderCapacityExhausted propagation.
	// "degrade" keeps shared providers Ready while marking Degraded. "block" also marks Ready=False.
	// +kubebuilder:validation:Enum=degrade;block
	CapacityFailurePolicy string `json:"capacityFailurePolicy,omitempty"`
}

type InputFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type SecretEnvVar struct {
	Name       string `json:"name"`
	SecretName string `json:"secretName"`
	Key        string `json:"key"`
	Optional   bool   `json:"optional,omitempty"`
}

type Artifact struct {
	Name string `json:"name"`
	Path string `json:"path,omitempty"`
	Key  string `json:"key,omitempty"`
	// +kubebuilder:validation:MaxLength=2048
	URL string `json:"url,omitempty"`
	// +kubebuilder:validation:Pattern=`^[a-f0-9]{64}$`
	SHA256 string `json:"sha256,omitempty"`
	// +kubebuilder:validation:Minimum=0
	Bytes            int64 `json:"bytes,omitempty"`
	VerifiedReadback bool  `json:"verifiedReadback,omitempty"`
}

type AgentProviderStatus struct {
	Conditions         []metav1.Condition `json:"conditions,omitempty"`
	UpdatedAt          *metav1.Time       `json:"updatedAt,omitempty"`
	ObservedGeneration int64              `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
type AgentProviderList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []AgentProvider `json:"items"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Source",type=string,JSONPath=`.spec.source.provider`
// +kubebuilder:printcolumn:name="Updated",type=date,JSONPath=`.status.syncedAt`
type ImplementationSpec struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   ImplementationSpecFields `json:"spec"`
	Status ImplementationSpecStatus `json:"status,omitempty"`
}

type ImplementationSpecFields struct {
	Source *ImplementationSourceRef `json:"source,omitempty"`
	VcsRef *LocalRef                `json:"vcsRef,omitempty"`
	// +kubebuilder:validation:MaxLength=131072
	Text string `json:"text"`
	// +kubebuilder:validation:MaxLength=256
	Summary string `json:"summary,omitempty"`
	// +kubebuilder:validation:MaxLength=131072
	Description string `json:"description,omitempty"`
	// +kubebuilder:validation:MaxItems=50
	AcceptanceCriteria []string                `json:"acceptanceCriteria,omitempty"`
	Labels             []string                `json:"labels,omitempty"`
	Contract           *ImplementationContract `json:"contract,omitempty"`
}

type ImplementationSourceRef struct {
	// +kubebuilder:validation:Enum=github;linear;manual;custom
	Provider   string `json:"provider"`
	ExternalId string `json:"externalId,omitempty"`
	URL        string `json:"url,omitempty"`
}

type ImplementationContract struct {
	// +kubebuilder:validation:MaxItems=50
	RequiredKeys []string `json:"requiredKeys,omitempty"`
	// +kubebuilder:validation:MaxItems=100
	Mappings []ImplementationContractMapping `json:"mappings,omitempty"`
}

type ImplementationContractMapping struct {
	// +kubebuilder:validation:MaxLength=256
	From string `json:"from"`
	// +kubebuilder:validation:MaxLength=256
	To string `json:"to"`
}

type ImplementationSpecStatus struct {
	SyncedAt           *metav1.Time       `json:"syncedAt,omitempty"`
	SourceVersion      string             `json:"sourceVersion,omitempty"`
	Conditions         []metav1.Condition `json:"conditions,omitempty"`
	UpdatedAt          *metav1.Time       `json:"updatedAt,omitempty"`
	ObservedGeneration int64              `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
type ImplementationSpecList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []ImplementationSpec `json:"items"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Provider",type=string,JSONPath=`.spec.provider`
// +kubebuilder:printcolumn:name="LastSync",type=date,JSONPath=`.status.lastSyncedAt`
type ImplementationSource struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   ImplementationSourceSpec   `json:"spec"`
	Status ImplementationSourceStatus `json:"status,omitempty"`
}

type ImplementationSourceSpec struct {
	// +kubebuilder:validation:Enum=github;linear
	Provider string                       `json:"provider"`
	Auth     ImplementationSourceAuth     `json:"auth"`
	Webhook  *ImplementationSourceWebhook `json:"webhook,omitempty"`
	Scope    *ImplementationScope         `json:"scope,omitempty"`
	Mapping  map[string]string            `json:"mapping,omitempty"`
}

type ImplementationSourceAuth struct {
	SecretRef SecretRef `json:"secretRef"`
}

type ImplementationSourceWebhook struct {
	// +kubebuilder:default=false
	Enabled bool `json:"enabled,omitempty"`
}

type ImplementationScope struct {
	Organization string   `json:"organization,omitempty"`
	Repository   string   `json:"repository,omitempty"`
	Project      string   `json:"project,omitempty"`
	Team         string   `json:"team,omitempty"`
	Labels       []string `json:"labels,omitempty"`
	Query        string   `json:"query,omitempty"`
}

type ImplementationSourceStatus struct {
	LastSyncedAt       *metav1.Time                     `json:"lastSyncedAt,omitempty"`
	LastWebhook        *ImplementationSourceWebhookSync `json:"lastWebhook,omitempty"`
	Conditions         []metav1.Condition               `json:"conditions,omitempty"`
	UpdatedAt          *metav1.Time                     `json:"updatedAt,omitempty"`
	ObservedGeneration int64                            `json:"observedGeneration,omitempty"`
}

type ImplementationSourceWebhookSync struct {
	IdempotencyKey string       `json:"idempotencyKey,omitempty"`
	DeliveryId     string       `json:"deliveryId,omitempty"`
	Provider       string       `json:"provider,omitempty"`
	ExternalId     string       `json:"externalId,omitempty"`
	SourceVersion  string       `json:"sourceVersion,omitempty"`
	ReceivedAt     *metav1.Time `json:"receivedAt,omitempty"`
	ProcessedAt    *metav1.Time `json:"processedAt,omitempty"`
	Attempts       int32        `json:"attempts,omitempty"`
	Status         string       `json:"status,omitempty"`
	Error          string       `json:"error,omitempty"`
}

// +kubebuilder:object:root=true
type ImplementationSourceList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []ImplementationSource `json:"items"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Provider",type=string,JSONPath=`.spec.provider`
type VersionControlProvider struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   VersionControlProviderSpec   `json:"spec"`
	Status VersionControlProviderStatus `json:"status,omitempty"`
}

type VersionControlProviderSpec struct {
	// +kubebuilder:validation:Enum=github;gitlab;bitbucket;gitea;generic
	Provider string `json:"provider"`
	// +kubebuilder:validation:Format=uri
	ApiBaseUrl string `json:"apiBaseUrl,omitempty"`
	// +kubebuilder:validation:Format=uri
	CloneBaseUrl string `json:"cloneBaseUrl,omitempty"`
	// +kubebuilder:validation:Format=uri
	WebBaseUrl string `json:"webBaseUrl,omitempty"`
	// +kubebuilder:validation:Enum=https;ssh
	CloneProtocol    string                                  `json:"cloneProtocol,omitempty"`
	SshHost          string                                  `json:"sshHost,omitempty"`
	SshUser          string                                  `json:"sshUser,omitempty"`
	Auth             *VersionControlProviderAuth             `json:"auth,omitempty"`
	RepositoryPolicy *VersionControlProviderRepositoryPolicy `json:"repositoryPolicy,omitempty"`
	Capabilities     *VersionControlProviderCapabilities     `json:"capabilities,omitempty"`
	Defaults         *VersionControlProviderDefaults         `json:"defaults,omitempty"`
}

type VersionControlProviderAuth struct {
	// +kubebuilder:validation:Enum=token;app;ssh;none
	Method   string                           `json:"method,omitempty"`
	Token    *VersionControlProviderTokenAuth `json:"token,omitempty"`
	App      *VersionControlProviderAppAuth   `json:"app,omitempty"`
	Ssh      *VersionControlProviderSshAuth   `json:"ssh,omitempty"`
	Username string                           `json:"username,omitempty"`
}

type VersionControlProviderTokenAuth struct {
	SecretRef *SecretRef `json:"secretRef,omitempty"`
	// +kubebuilder:validation:Enum=pat;fine_grained;api_token;access_token
	Type string `json:"type,omitempty"`
}

type VersionControlProviderAppAuth struct {
	AppId               intstr.IntOrString `json:"appId,omitempty"`
	InstallationId      intstr.IntOrString `json:"installationId,omitempty"`
	PrivateKeySecretRef *SecretRef         `json:"privateKeySecretRef,omitempty"`
	// +kubebuilder:validation:Minimum=0
	TokenTtlSeconds int32 `json:"tokenTtlSeconds,omitempty"`
}

type VersionControlProviderSshAuth struct {
	PrivateKeySecretRef    *SecretRef    `json:"privateKeySecretRef,omitempty"`
	KnownHostsConfigMapRef *ConfigMapRef `json:"knownHostsConfigMapRef,omitempty"`
}

type VersionControlProviderRepositoryPolicy struct {
	// +kubebuilder:validation:MaxItems=200
	Allow []string `json:"allow,omitempty"`
	// +kubebuilder:validation:MaxItems=200
	Deny []string `json:"deny,omitempty"`
}

type VersionControlProviderCapabilities struct {
	Read         bool `json:"read,omitempty"`
	Write        bool `json:"write,omitempty"`
	PullRequests bool `json:"pullRequests,omitempty"`
}

type VersionControlProviderDefaults struct {
	BaseBranch                   string                                     `json:"baseBranch,omitempty"`
	BranchTemplate               string                                     `json:"branchTemplate,omitempty"`
	BranchConflictSuffixTemplate string                                     `json:"branchConflictSuffixTemplate,omitempty"`
	CommitAuthorName             string                                     `json:"commitAuthorName,omitempty"`
	CommitAuthorEmail            string                                     `json:"commitAuthorEmail,omitempty"`
	PullRequest                  *VersionControlProviderPullRequestDefaults `json:"pullRequest,omitempty"`
}

type VersionControlProviderPullRequestDefaults struct {
	Enabled       bool   `json:"enabled,omitempty"`
	Draft         bool   `json:"draft,omitempty"`
	TitleTemplate string `json:"titleTemplate,omitempty"`
	BodyTemplate  string `json:"bodyTemplate,omitempty"`
}

type VersionControlProviderStatus struct {
	Conditions         []metav1.Condition `json:"conditions,omitempty"`
	LastValidatedAt    *metav1.Time       `json:"lastValidatedAt,omitempty"`
	UpdatedAt          *metav1.Time       `json:"updatedAt,omitempty"`
	ObservedGeneration int64              `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
type VersionControlProviderList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []VersionControlProvider `json:"items"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Type",type=string,JSONPath=`.spec.type`
// +kubebuilder:printcolumn:name="Default",type=boolean,JSONPath=`.spec.default`
type Memory struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   MemorySpec   `json:"spec"`
	Status MemoryStatus `json:"status,omitempty"`
}

type MemorySpec struct {
	// +kubebuilder:validation:Enum=postgres;redis;weaviate;pinecone;custom
	Type       string           `json:"type"`
	Connection MemoryConnection `json:"connection"`
	// +kubebuilder:validation:Items:Enum=vector;kv;blob
	Capabilities []string `json:"capabilities,omitempty"`
	// +kubebuilder:default=false
	Default bool `json:"default,omitempty"`
}

type MemoryConnection struct {
	SecretRef SecretRef `json:"secretRef"`
}

type MemoryStatus struct {
	LastCheckedAt      *metav1.Time       `json:"lastCheckedAt,omitempty"`
	Conditions         []metav1.Condition `json:"conditions,omitempty"`
	UpdatedAt          *metav1.Time       `json:"updatedAt,omitempty"`
	ObservedGeneration int64              `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
type MemoryList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Memory `json:"items"`
}

type SecretRef struct {
	Name string `json:"name"`
	Key  string `json:"key,omitempty"`
}

type ConfigMapRef struct {
	Name string `json:"name"`
	Key  string `json:"key,omitempty"`
}

type SystemPromptRef struct {
	// +kubebuilder:validation:Enum=Secret;ConfigMap
	Kind string `json:"kind"`
	Name string `json:"name"`
	Key  string `json:"key"`
}

type LocalRef struct {
	Name string `json:"name"`
}
